import { expect } from "bun:test";
import { domTest } from "@/test/dom";
import { usageOf } from "@/test/firstRunDaemon";

domTest("an agent signed out is told only when it is in use, or when a daemon does not say", import.meta.path, async ({ render }) => {
  const { UsageMeterView } = await import("./UsageMeter");
  const told = () => [...document.querySelectorAll<HTMLElement>('[data-testid="usage-signed-out"]')].map((row) => row.dataset.agent);
  const props = { now: 0, reading: false, onRefresh: () => {} };
  await render(<UsageMeterView {...props} agents={[usageOf("claude", { used: true }), usageOf("codex", { used: false }), usageOf("vibe")]} />);
  expect(told()).toEqual(["claude", "vibe"]);
  await render(<UsageMeterView {...props} agents={[usageOf("codex", { used: false })]} />);
  expect(document.body.textContent).toBe("");
});
