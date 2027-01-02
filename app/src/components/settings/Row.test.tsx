import { expect, spyOn } from "bun:test";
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

domTest("a field's suggestions open in the app's own list: all of them, then those that hold what is typed", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "font-code", settings: appSettings({ appearance: { ...appearance, code_font: "Menlo" } }) });
  const font = '[data-testid="font-code"]';
  const offered = () => options().map((option) => option.textContent);
  await dom.click(font);
  expect(offered().length).toBe(8);
  await dom.fill(font, "geist");
  expect(offered()).toEqual(["Geist Mono"]);
  await press("Escape");
  expect([offered(), !!document.querySelector('[role="dialog"]'), daemon.changes]).toEqual([[], true, []]);
  await press("ArrowDown");
  await press("Enter");
  expect([offered(), document.querySelector<HTMLInputElement>(font)?.value]).toEqual([[], "Geist Mono"]);
  // Another font than those is as good, and Enter keeps it as typed.
  await dom.fill(font, "Mono");
  await press("Enter");
  expect(daemon.changes).toEqual(["Geist Mono", "Mono"].map((code_font) => ({ appearance: { code_font } })));
});

domTest("a suggestion clicked is saved once, the field keeping the keyboard", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "font-code" });
  const field = document.querySelector<HTMLElement>('[data-testid="font-code"]')!;
  field.focus();
  await dom.click('[data-testid="font-code"]');
  const fira = options().find((option) => option.textContent === "Fira Code")!;
  const down = new window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => void fira.dispatchEvent(down));
  expect([down.defaultPrevented, options().length]).toEqual([true, 8]);
  await act(async () => fira.click());
  await act(async () => field.blur());
  expect([daemon.changes, options()]).toEqual([[{ appearance: { code_font: "Fira Code" } }], []]);
});

domTest("what is typed while the daemon keeps a field stays, and the same text is not given twice", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "font-code" });
  const font = '[data-testid="font-code"]';
  const field = () => document.querySelector<HTMLInputElement>(font)!;
  const slow = deferred<void>();
  daemon.slow = slow.promise;
  await act(async () => field().focus());
  await dom.fill(font, "Menlo");
  await press("Enter");
  await act(async () => field().blur());
  await act(async () => field().focus());
  await dom.fill(font, "Menlo, Courier");
  slow.resolve();
  await dom.until(() => daemon.settings.appearance.code_font === "Menlo");
  expect([daemon.changes.length, field().value]).toEqual([1, "Menlo, Courier"]);
  await act(async () => field().blur());
  await dom.until(() => daemon.settings.appearance.code_font === "Menlo, Courier");
  // Changed elsewhere, here by the way back to the app's own: the field follows.
  await dom.click('[data-testid="font-code-back"]');
  await dom.until(() => field().value === "");
  // The same text again is a change again, and so is going back before the daemon answered.
  const later = deferred<void>();
  daemon.slow = later.promise;
  await act(async () => field().focus());
  await dom.fill(font, "Menlo, Courier");
  await act(async () => field().blur());
  await act(async () => field().focus());
  await dom.fill(font, "");
  await act(async () => field().blur());
  later.resolve();
  await dom.until(() => daemon.changes.length === 5 && daemon.settings.appearance.code_font === "");
  expect([daemon.changes.slice(3), field().value]).toEqual([["Menlo, Courier", ""].map((code_font) => ({ appearance: { code_font } })), ""]);
});

domTest("the arrows keep the suggestion they reach in sight, the mouse moves nothing", file, async (dom) => {
  await settingsWindow(dom, { link: "font-code" });
  await dom.click('[data-testid="font-code"]');
  const seen: (string | null)[] = [];
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { seen.push(this.textContent); });
  await press("ArrowUp");
  await act(async () => void options()[2].dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true })));
  await press("ArrowDown");
  expect(seen).toEqual(["IBM Plex Mono", "Menlo"]);
});

domTest("a field shows the last text given while the daemon answers the others, and what is kept once one is refused", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "font-code" });
  const field = () => document.querySelector<HTMLInputElement>('[data-testid="font-code"]')!;
  const give = async (text: string) => {
    await act(async () => field().focus());
    await dom.fill('[data-testid="font-code"]', text);
    await press("Enter");
  };
  const first = deferred<void>();
  const second = deferred<void>();
  daemon.slow = first.promise;
  await give("Menlo");
  await give("Fira Code");
  daemon.slow = second.promise;
  first.resolve();
  await dom.until(() => daemon.changes.length === 2);
  expect([daemon.settings.appearance.code_font, field().value]).toEqual(["Menlo", "Fira Code"]);
  second.resolve();
  await dom.until(() => daemon.settings.appearance.code_font === "Fira Code");
  daemon.answers["settings.set"] = new Error("the disk is full");
  await give("Courier");
  await dom.until(() => field().value === "Fira Code");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not change it: the disk is full");
});
