import { expect } from "bun:test";
import type { AgentModel } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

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
