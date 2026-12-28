import { expect } from "bun:test";
import { domTest } from "@/test/dom";

domTest("the About window says which build this is, opens its two links and closes with Escape or ⌘W", import.meta.path, async ({ render }) => {
  const asked: Array<[string, unknown]> = [];
  Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (command: string, given: unknown) => void asked.push([command, given]) } });
  const { AboutWindow } = await import("./aboutWindow");
  const notes = "https://github.com/acme/chauffeur/releases/tag/v1.2.3";
  await render(<AboutWindow hash={`#${new URLSearchParams({ name: "Chauffeur", version: "1.2.3", build: "1.2.3+0bcd7a5.20261228090512", notes })}`} />);
  expect(document.querySelector("h1")!.textContent).toBe("Chauffeur");
  expect(document.body.textContent).toContain("Version 1.2.3 (0bcd7a5)");

  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  const done = async (what: () => void, asks = true) => {
    asked.length = 0;
    what();
    // What calls the shell is loaded on demand, which takes a while on a busy machine.
    for (let left = 400; asks && !asked.length && left > 0; left--) await pause();
    await pause();
    return asked.map(([command, given]) => [command, (given as { url?: string } | undefined)?.url]);
  };
  const [news, support] = document.querySelectorAll("button");
  expect(await done(() => news.click())).toEqual([["open_url", notes]]);
  expect(await done(() => support.click())).toEqual([["open_url", "https://chauffeur.askdialog.com/support"]]);
  const press = (key: string, more: KeyboardEventInit = {}, asks = true) =>
    done(() => void window.dispatchEvent(new window.KeyboardEvent("keydown", { key, ...more })), asks);
  expect(await press("w", {}, false)).toEqual([]);
  expect(await press("w", { metaKey: true })).toEqual([["close_about_window", undefined]]);
  expect(await press("Escape")).toEqual([["close_about_window", undefined]]);
});
