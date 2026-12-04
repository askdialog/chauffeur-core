import { expect, test } from "bun:test";
import type { AgentModels, ChildModelRule } from "@chauffeur/protocol";
import { childWorkspaceRule, creationModelFields } from "./childWorkspaceModel";

const general: ChildModelRule = { parent_agent: "claude", child_agent: "codex", child_model: "gpt" };
const alias = { ...general, parent_model: "opus", child_model: "fast" };
const exact = { ...general, parent_model: "claude-opus-5-5", child_model: "large" };
const chat = { agent: "claude" as const, model: "claude-opus-5-5" };
const catalog: AgentModels[] = [{ agent: "claude", error: null, models: [{
  id: "opus", resolved: chat.model, name: "Opus", is_default: true, description: "",
  supports_fast: false, efforts: [], default_effort: null,
}] }];
const settings = { enabled: true, rules: [general, alias] };

test("a raw match takes precedence over a catalog alias and an agent-wide rule", () => {
  expect(childWorkspaceRule({ ...settings, rules: [...settings.rules, exact] }, chat, catalog)).toEqual(exact);
  expect(childWorkspaceRule(settings, chat, catalog)).toEqual(alias);
  expect(childWorkspaceRule(settings, { ...chat, model: null }, catalog)).toEqual(general);
});

test("routing is scoped to an identified parent agent and enabled settings", () => {
  expect(childWorkspaceRule(settings, null, catalog)).toBeUndefined();
  expect(childWorkspaceRule(settings, { ...chat, agent: "vibe" }, catalog)).toBeUndefined();
  expect(childWorkspaceRule(undefined, chat, catalog)).toBeUndefined();
  expect(childWorkspaceRule({ ...settings, enabled: false }, chat, catalog)).toBeUndefined();
});

test("only an automatic rule leaves all first-chat model fields to the daemon", () => {
  const choice = { agent: "codex", model: "gpt", effort: "high", fast: true } as const;
  expect(creationModelFields(choice, true)).toEqual({});
  expect(creationModelFields(choice, false)).toEqual(choice);
});
