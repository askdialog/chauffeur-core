import { expect } from "bun:test";
import { act } from "react";
import { deferred, domTest, press } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const { workspaces, appearance } = appSettings();
const options = () => [...document.querySelectorAll<HTMLElement>("[data-popover] [role=option]")];

domTest("a value set by hand in the settings file is offered with the usual ones", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "idle-minutes", settings: appSettings({ workspaces: { ...workspaces, idle_session_minutes: 45 } }) });
  expect(document.querySelector('button[data-testid="idle-minutes"]')?.textContent).toBe("After 45 min");
  await dom.click('button[data-testid="idle-minutes"]');
  expect(options().map((option) => option.textContent)).toEqual(["After 45 min", "After 5 min", "After 15 min", "After 30 min", "After 1 h", "After 2 h", "After 4 h", "Never"]);
  await act(async () => options().at(-1)?.click());
  expect(daemon.changes).toEqual([{ workspaces: { idle_session_minutes: 0 } }]);
  // The repos are listed again after it, which may take long: the next change does not wait for them.
  await dom.click('button[data-testid="agent-browser"]');
  expect(daemon.changes[1]).toEqual({ agent_browser: true });
});

domTest("the first value picked again is no change of the user's", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "font-code-size", settings: appSettings({ appearance: { ...appearance, code_size: 13 } }) });
  expect(document.querySelector('[data-testid="font-code-size-back"]')?.textContent).toBe(" Back to “12 px”");
  await dom.click('button[data-testid="font-code-size"]');
  await act(async () => options().find((option) => option.textContent === "12 px")?.click());
  expect(daemon.changes).toEqual([{ appearance: { code_size: 0 } }]);
  expect(document.querySelector('[data-testid="font-code-size-back"]')).toBeNull();
});

domTest("a field saves on Enter, and a number out of range goes back to what it was", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "daemon-port" });
  const port = '[data-testid="daemon-port"]';
  await dom.fill(port, "80");
  await press("Enter");
  expect([daemon.changes, document.querySelector<HTMLInputElement>(port)?.value]).toEqual([[], "47833"]);
  await dom.fill(port, "48000");
  await press("Enter");
  expect(daemon.changes).toEqual([{ daemon_port: 48000 }]);
});

domTest("a control takes its name and its sentence from its line", file, async (dom) => {
  await settingsWindow(dom, { link: "prompt-suggestions" });
  const control = document.querySelector('button[data-testid="prompt-suggestions"]');
  const text = (attribute: string) => document.getElementById(control?.getAttribute(attribute) ?? "")?.textContent;
  expect([control?.getAttribute("role"), text("aria-labelledby"), text("aria-describedby")]).toEqual(["switch", "Suggest my next message", "Claude offers what comes next, Tab takes it."]);
});

domTest("a change under way takes the keyboard from no control, and the next one waits for its turn", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "prompt-suggestions" });
  const { promise, resolve } = deferred<void>();
  daemon.slow = promise;
  const lines = ["prompt-suggestions", "agent-browser"].map((id) => `button[data-testid="${id}"]`);
  for (const line of lines) {
    await dom.click(line);
    expect([line, document.querySelector<HTMLButtonElement>(line)?.disabled]).toEqual([line, false]);
  }
  expect(daemon.changes).toEqual([{ prompt_suggestions: false }]);
  resolve();
  await dom.until(() => lines.every((line, i) => document.querySelector(line)?.getAttribute("aria-checked") === String(i === 1)));
  expect(daemon.changes).toEqual([{ prompt_suggestions: false }, { agent_browser: true }]);
});
