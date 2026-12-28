import { expect } from "bun:test";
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
