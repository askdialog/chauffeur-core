import { expect, spyOn } from "bun:test";
import type { AgentModel } from "@chauffeur/protocol";
import { act, useState } from "react";
import type { ModelChoice } from "@/lib/models";
import { type DomTest, domTest, press, pressTab } from "@/test/dom";

const file = import.meta.path;

const model = (id: string, name: string): AgentModel => ({
  id, name, resolved: null, description: `${name}, described`, efforts: [], default_effort: null, supports_fast: false, is_default: id === "sonnet",
});
const claude = { agent: "claude" as const, error: null, models: [model("sonnet", "Sonnet")] };
const choice = { agent: "claude" as const, model: "sonnet", effort: null, fast: false };
const rows = () => [...document.querySelectorAll("[data-popover] [role=option]")].map((row) => row.textContent);
const local = '[title^="Models that run on this machine"]';

domTest("the picker opens on a row of its own for the local models, which lists only them", file, async ({ render, click }) => {
  const { useApp } = await import("@/state/app");
  const { ModelPicker } = await import("./ModelPicker");
  useApp.setState({ models: [claude, { agent: "codex", error: null, models: [model("gpt", "GPT"), model("ollama/qwen3.8", "qwen3.8 (local)")] }] });
  await render(<ModelPicker value={choice} onChange={() => {}} />);
  await click('[data-testid="model-picker"]');
  expect(document.querySelector(local)?.textContent).toBe("Local models1");
  await click(local);
  expect(rows()).toEqual([expect.stringMatching(/^qwen3\.8The best we tried/)]);
});

domTest("without a local model, that row opens the settings that install one", file, async ({ render, click }) => {
  const { useApp } = await import("@/state/app");
  const { ModelPicker } = await import("./ModelPicker");
  useApp.setState({ models: [claude] });
  await render(<ModelPicker value={choice} onChange={() => {}} />);
  await click('[data-testid="model-picker"]');
  expect(document.querySelector(local)?.textContent).toBe("Local modelsSet up");
  await click(local);
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsSection: "local-models" });
  expect(document.querySelector("[data-popover]")).toBeNull();
});

const focused = () => document.activeElement?.textContent ?? "";
const search = '[data-testid="model-search"]';

/** The picker as a form's field, open, with two favorites whose effort and speed can change. */
async function field({ render, click, until }: DomTest) {
  const { useApp } = await import("@/state/app");
  const { ModelPicker } = await import("./ModelPicker");
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const models = [model("sonnet", "Sonnet"), model("opus", "Opus")].map((one) => ({ ...one, efforts: ["low", "high"], default_effort: "low", supports_fast: true }));
  const favorites = models.map(({ id }) => ({ agent: "claude" as const, model: id, effort: "low", fast: false }));
  useApp.setState({ models: [{ ...claude, models }], loadout: favorites });
  const picked: ModelChoice[] = [];
  function Field() {
    const [value, setValue] = useState<ModelChoice>({ ...choice, effort: "low" });
    return <ModelPicker field value={value} onChange={(next) => { picked.push(next); setValue(next); }} />;
  }
  await render(<Field />);
  const open = async () => {
    await click('[data-testid="model-picker"]');
    await until(() => !!document.activeElement?.matches(search));
  };
  await open();
  return { picked, open };
}

/** Tab, until what has the keyboard says `name`. */
async function tabTo(name: string) {
  for (let i = 0; i < 12 && !focused().startsWith(name); i++) await pressTab();
  expect(focused()).toStartWith(name);
}

domTest("effort and speed are reached with Tab, and Enter presses what has the keyboard rather than a model of the list", file, async (dom) => {
  const { picked } = await field(dom);
  await press("ArrowDown");
  await tabTo("Effort");
  await press("Enter");
  // In the levels, at the one in use.
  await dom.until(() => focused() === "Low");
  await press("ArrowDown");
  expect(focused()).toBe("High");
  await press("Enter");
  expect(picked).toEqual([{ ...choice, effort: "high" }]);
  expect(focused()).toStartWith("Effort");
  await tabTo("Fast");
  await press("Enter");
  expect(picked.at(-1)).toEqual({ ...choice, effort: "high", fast: true });
  expect([document.activeElement?.getAttribute("role"), document.activeElement?.getAttribute("aria-checked")]).toEqual(["switch", "true"]);
});

domTest("the arrows go through the list from wherever the keyboard is, the search saying which model it is on", file, async (dom) => {
  const { picked, open } = await field(dom);
  const on = () => document.getElementById(document.querySelector(search)?.getAttribute("aria-activedescendant") ?? "")?.textContent;
  expect(on()).toStartWith("Sonnet");
  await tabTo("Effort");
  await press("ArrowDown");
  expect([document.activeElement?.matches(search), on()?.startsWith("Opus")]).toEqual([true, true]);
  expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  await press("Enter");
  expect(picked).toEqual([{ ...choice, model: "opus", effort: "low" }]);
  // The keyboard is back on the field, where it goes on from; not after a click elsewhere, which takes it.
  const closed = () => [document.querySelector("[data-popover]"), document.activeElement?.getAttribute("data-testid")];
  expect(closed()).toEqual([null, "model-picker"]);
  await open();
  await act(async () => document.body.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true })));
  expect(closed()).toEqual([null, null]);
});

domTest("Escape leaves the levels for their line, then the picker for its field", file, async (dom) => {
  const { picked } = await field(dom);
  await tabTo("Effort");
  await press("Enter");
  await dom.until(() => focused() === "Low");
  await press("Escape");
  expect([focused().startsWith("Effort"), document.querySelectorAll("[data-popover]").length]).toEqual([true, 1]);
  await press("Escape");
  expect([document.querySelector("[data-popover]"), document.activeElement?.getAttribute("data-testid"), picked]).toEqual([null, "model-picker", []]);
});

domTest("the keys the open picker shows work in a form too", file, async (dom) => {
  const { picked } = await field(dom);
  const { isMac } = await import("@/lib/keys");
  await press("E", { code: "KeyE", shiftKey: true, metaKey: isMac, ctrlKey: !isMac });
  expect(picked).toEqual([{ ...choice, effort: "low", fast: true }]);
});
