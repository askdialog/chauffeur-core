import { expect, test } from "bun:test";
import { availableGroups, searchSettings, sectionNames } from "./settingsSearch";

test("option words and aliases find their settings without knowing the section", () => {
  expect(searchSettings("font", false).map((r) => r.target)).toEqual(["font-interface", "font-code", "font-terminal"]);
  expect(searchSettings("startup", false)[0]?.target).toBe("start-at-login");
  expect(searchSettings("sound", false)[0]?.section).toBe("notifications");
  expect(searchSettings("  TERMINAL font  ", false).map((r) => r.target)).toEqual(["font-terminal"]);
});

test("empty and unmatched queries return no unrelated options", () => {
  expect(searchSettings("   ", true)).toEqual([]);
  expect(searchSettings("unfindable-setting", true)).toEqual([]);
  expect(searchSettings("font sound", true)).toEqual([]);
});

test("saved prompts are found under prompts, snippets and saved replies", () => {
  for (const query of ["prompts", "snippets", "saved replies"]) {
    expect(searchSettings(query, false).map((r) => r.section)).toEqual(["prompts"]);
  }
});

test("every section has one home in the seven groups and private integrations stay hidden", () => {
  const groups = availableGroups(true);
  expect(groups).toHaveLength(7);
  expect(Object.keys(sectionNames).sort()).toEqual(groups.flatMap((g) => g.sections).sort());
  expect(availableGroups(false).flatMap((g) => g.sections)).not.toContain("slack");
});

test("model choices, browser, repositories and wake are searchable by task", () => {
  for (const [query, target] of [
    ["default model", "chat-default"], ["favorites", "llm-favorites"], ["browser", "agent-browser"],
    ["effort", "favorite-effort"], ["fast", "favorite-fast"], ["child fast", "child-fast"],
    ["child effort", "child-effort"], ["fallback", "child-model-switch"],
  ]) expect(searchSettings(query, false).map((option) => option.target)).toContain(target);
  expect(searchSettings("github organization", false)[0]?.section).toBe("repositories");
  expect(searchSettings("wake", false)[0]?.section).toBe("daily-review");
});
