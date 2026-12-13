import { expect, mock, spyOn } from "bun:test";
import type { AppSettings, LoadoutEntry, SettingsUpdate } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";

const sol: LoadoutEntry = { agent: "codex", model: "sol", fast: false };
const luna = { ...sol, model: "luna" };
const nova = { ...sol, model: "nova" };
const save = '[data-testid="save-model"]';

async function setup(target: string | null, settings: Partial<AppSettings> = {}, success = true) {
  const { ModelSettings } = await import("./ModelSettings");
  const { useApp, client } = await import("@/state/app");
  const models = [sol, luna, nova].map(({ model }) => ({
    id: model, name: model, efforts: ["medium", "high"], default_effort: "medium", resolved: null,
    description: "", supports_fast: model !== "nova", is_default: model === "sol",
  }));
  useApp.setState({ chatDefault: settings.chat_default, models: [{ agent: "codex", models, error: null }], loadout: [sol, luna] });
  const update = mock(async (_change: SettingsUpdate) => success);
  // Only model settings are read by this panel.
  const snapshot = { daily_review: { enabled: false, wake: true, agent: null, model: null }, ...settings } as AppSettings;
  return { panel: <ModelSettings settings={snapshot} update={update} target={target} busy={false} />, update, client };
}

async function choose(selector: string, text: string, index = 0) {
  const select = document.querySelectorAll<HTMLSelectElement>(selector)[index];
  const option = Array.from(select.options).find((item) => item.textContent === text)!;
  await act(async () => {
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

domTest("a new child rule saves only after the user picks both models", import.meta.path, async ({ render, click }) => {
  const { panel, update } = await setup("child-model-switch");
  await render(panel);
  await click('button[aria-expanded="false"]');
  await click('[data-testid="add-exception"]');
  const disabled = () => document.querySelector<HTMLButtonElement>(save)!.disabled;
  expect(disabled()).toBe(true);
  await choose("select", "Codex · sol", 2);
  expect(disabled()).toBe(true);
  await choose("select", "Claude Code · All models", 1);
  expect(disabled()).toBe(false);
  await click(save);
  expect(update).toHaveBeenCalledWith({ child_models: { enabled: true, rules: [
    { parent_agent: "claude", child_agent: "codex", child_model: "sol", fast: false },
  ] } });
});

domTest("disabled exceptions survive editing the primary and reordering fallbacks", import.meta.path, async ({ render, click }) => {
  const rules = [{ parent_agent: "claude", child_agent: "codex", child_model: "retired" }] as const;
  const { panel, update } = await setup("child-fast", { child_models: { enabled: false, rules: [...rules], default: sol, fallbacks: [luna, nova] } });
  await render(panel);
  expect(document.body.textContent).toContain("retired");
  await click('[data-testid="child-fast"]');
  await choose('[data-testid="child-effort"]', "High");
  await click('[title="Move fallback 2 up"]');
  await click(save);
  expect(update).toHaveBeenCalledWith({ child_models: { enabled: false, rules: [...rules],
    default: { ...sol, fast: true, effort: "high" }, fallbacks: [nova, luna] } });
});

domTest("saving a review override preserves schedule and wake settings and keeps a rejected draft open", import.meta.path, async ({ render, click }) => {
  const { panel, update } = await setup("daily-review-model-override", {}, false);
  await render(panel);
  await choose("select", "Codex · luna");
  await click('[role="switch"]');
  await click(save);
  expect(update).toHaveBeenCalledWith({ daily_review: { enabled: false, wake: true, ...luna, fast: true } });
  expect(document.querySelector('[aria-checked="true"]')).not.toBeNull();
});

domTest("CLI inheritance clears both override keys", import.meta.path, async ({ render, click }) => {
  const { panel, update } = await setup("cli-model-switch", { default_agent: "codex", default_model: "luna", default_fast: true });
  await render(panel);
  await choose("select", "Same as new chats · sol");
  await click(save);
  expect(update).toHaveBeenCalledWith({ default_agent: "", default_model: "" });
});

domTest("reordering shortcuts pins the old implicit chat default first", import.meta.path, async ({ render, click }) => {
  const { panel, client } = await setup("favorite-effort");
  const call = spyOn(client, "call").mockResolvedValue({});
  await render(panel);
  expect(document.querySelector('[data-testid="favorite-effort"]')).not.toBeNull();
  await click('[title="Move sol down"]');
  expect(call).toHaveBeenCalledWith("settings.set", { chat_default: sol });
  expect(call).toHaveBeenCalledWith("loadout.set", { entries: [luna, sol] });
});

domTest("the chat default saves without moving favorites", import.meta.path, async ({ render, click }) => {
  const { panel, update, client } = await setup(null);
  const call = spyOn(client, "call").mockResolvedValue({});
  await render(panel);
  await click('[data-testid="chat-default"]');
  await choose("select", "Codex · luna");
  await click(save);
  expect(update).toHaveBeenCalledWith({ chat_default: luna });
  expect(call).not.toHaveBeenCalled();
});

domTest("a rule keeps its own fallback options when the default is inherited", import.meta.path, async ({ render, click }) => {
  const rule = { parent_agent: "claude", child_agent: "codex", child_model: "luna" } as const;
  const { panel, update } = await setup("child-effort", { child_models: { enabled: true, rules: [rule] } });
  await render(panel);
  expect(document.querySelector('[data-testid="child-effort"] select')).not.toBeNull();
  await click('[data-testid="add-fallback"]');
  await click('[aria-label="Fast mode for sol"]');
  await choose('[aria-label="Reasoning effort for sol"]', "High");
  await click(save);
  expect(update).toHaveBeenCalledWith({ child_models: { enabled: true, rules: [
    { ...rule, fallbacks: [{ ...sol, fast: true, effort: "high" }] },
  ] } });
  expect(document.body.textContent).toContain("Claude Code → luna");
});

domTest("favorite speed search opens the editor and an explicit default stays untouched", import.meta.path, async ({ render, click }) => {
  const { panel, update, client } = await setup("favorite-fast", { chat_default: nova });
  const call = spyOn(client, "call").mockResolvedValue({});
  await render(panel);
  await click('[data-testid="favorite-fast"]');
  expect(update).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith("loadout.set", { entries: [{ ...sol, fast: true }, luna] });
});
