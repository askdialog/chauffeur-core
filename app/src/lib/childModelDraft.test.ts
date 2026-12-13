import { expect, test } from "bun:test";
import type { AgentModels, ChildModelRule, LoadoutEntry } from "@chauffeur/protocol";
import { validateChildren } from "./childModelDraft";

const catalog: AgentModels[] = [{ agent: "codex", error: null, models: [
  { id: "sol", name: "Sol", resolved: "sol-1", description: "", efforts: [], default_effort: null, supports_fast: false, is_default: true },
] }];
const entry: LoadoutEntry = { agent: "codex", model: "sol", fast: false };
const alias = { ...entry, model: "sol-1" };
const rule: ChildModelRule = { parent_agent: "codex", child_agent: "codex", child_model: "sol" };

test("a model-specific exception may coexist with an agent-wide one but cannot repeat a parent alias", () => {
  const draft = { enabled: true, rules: [rule, { ...rule, parent_model: entry.model }] };
  expect(validateChildren(draft, catalog)).toEqual(draft);
  expect(validateChildren({ ...draft, rules: [...draft.rules, { ...rule, parent_model: alias.model }] }, catalog)).toContain("already exists");
});

test("each fallback chain rejects repetitions even with another spelling or speed", () => {
  expect(validateChildren({ enabled: true, rules: [{ ...rule, fallbacks: [alias] }] }, catalog)).toContain("different model");
  expect(validateChildren({ enabled: true, rules: [], default: { ...entry, model: "other" },
    fallbacks: [entry, { ...alias, fast: true }] }, catalog)).toContain("different model");
});
