import { expect, mock } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";

domTest("a new child rule saves only after the user picks both models", import.meta.path, async ({ render, click }) => {
  const { ChildModelRules } = await import("./ChildModelRules");
  const save = mock(async () => true);
  const model = { id: "sol", name: "Sol", efforts: [], default_effort: null, resolved: null, description: "", supports_fast: false, is_default: true };
  await render(<ChildModelRules catalog={[{ agent: "codex", models: [model], error: null }]} rules={[]} busy={false} save={save} />);
  await click("button");
  const [parent, child] = document.querySelectorAll("select");
  const submit = document.querySelector<HTMLButtonElement>("fieldset button")!;
  expect(parent.selectedOptions[0].disabled).toBe(true);
  expect(child.selectedOptions[0].disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  const choose = async (select: HTMLSelectElement, text: string) => {
    const option = Array.from(select.options).find((item) => item.textContent === text)!;
    await act(async () => {
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  await choose(parent, "Claude Code · All models");
  expect(submit.disabled).toBe(true);
  await choose(child, "Codex · Sol");
  await click("fieldset button");
  expect(save).toHaveBeenCalledWith([{ parent_agent: "claude", parent_model: undefined, child_agent: "codex", child_model: "sol" }]);
});
