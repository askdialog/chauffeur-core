import { expect } from "bun:test";
import { isMac, kbd } from "@/lib/keys";
import { domTest, press } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const { keyboard } = appSettings();
const keys = '[data-testid="shortcut-keys-chat.new"]';

domTest("a shortcut recorded, then given its first keys back, leaves the others as they are, one changed in another window included", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "keyboard" });
  const bindings = () => daemon.settings.keyboard.bindings;
  daemon.settings = { ...daemon.settings, keyboard: { ...keyboard, bindings: { "settings.open": "⇧⌘P" } } };
  await dom.click(keys);
  expect(document.querySelector(keys)?.textContent).toBe("Press keys…");
  await press("J", { code: "KeyJ", ctrlKey: true, shiftKey: true });
  expect(Object.keys(bindings())).toEqual(["settings.open", "chat.new"]);
  const recorded = document.querySelector(keys)?.textContent;
  expect(recorded).not.toBe("Press keys…");
  daemon.settings = { ...daemon.settings, keyboard: { ...keyboard, bindings: { ...bindings(), "sidebar.toggle": "⇧⌘O" } } };
  await dom.click(keys);
  await press("Backspace");
  expect(Object.keys(bindings())).toEqual(["settings.open", "sidebar.toggle"]);
  expect(document.querySelector(keys)?.textContent).not.toBe(recorded);
});

domTest("dictating takes other keys as any shortcut does, and its own back, which no other can have", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "keyboard" });
  const bindings = () => daemon.settings.keyboard.bindings;
  const dictate = '[data-testid="shortcut-keys-dictation.toggle"]';
  expect(document.querySelector(dictate)?.textContent).toBe(kbd("⌘D"));
  await dom.click(dictate);
  await press("j", { code: "KeyJ", ctrlKey: true });
  expect(Object.keys(bindings())).toEqual(["dictation.toggle"]);
  await dom.click(dictate);
  await press("d", { code: "KeyD", metaKey: isMac, ctrlKey: !isMac });
  expect(bindings()).toEqual({});
  await dom.click(keys);
  await press("d", { code: "KeyD", metaKey: isMac, ctrlKey: !isMac });
  expect(document.querySelector('[data-testid="shortcut-refused-chat.new"]')?.textContent).toContain("stays Dictate");
});
