import { expect } from "bun:test";
import { domTest } from "@/test/dom";

domTest("a Mac banner routes its click even when it launched the app, and muting preserves the Dock", import.meta.path, async () => {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  let click: (() => Promise<void>) | undefined;
  let pending: unknown;
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    transformCallback(callback: () => Promise<void>) {
      click = callback;
      return 1;
    },
    async invoke(command: string, args: Record<string, unknown>) {
      calls.push({ command, args });
      if (command === "send_banner") pending = args.target;
      if (command === "take_banner_target") {
        const id = pending;
        pending = null;
        return id;
      }
    },
  };
  const { listenForBanners, notify, setDockLabel } = await import("./native");
  const { useDesktopNotifications } = await import("./desktopNotifications");
  const opened: unknown[] = [];
  const chat = { workspace: "workspace", chat: "chat" };
  await notify("Workspace", "Agent needs input", chat, "needs_input");
  await listenForBanners(async (target) => { opened.push(target); });
  expect(opened).toEqual([chat]);
  await notify("Chauffeur", "Mention", { mention: "m" }, "comments");
  await click?.();
  await click?.();
  expect(opened).toEqual([chat, { mention: "m" }]);
  useDesktopNotifications.setState({ banners: false });
  await notify("Workspace", "Finished", chat, "finished");
  expect(calls.filter((c) => c.command === "send_banner")).toHaveLength(2);
  await setDockLabel("2");
  await setDockLabel("•");
  await setDockLabel();
  expect(calls.filter((c) => c.command === "plugin:window|set_badge_label").map((c) => c.args.value))
    .toEqual(["2", "•", undefined]);
});

domTest("a Mac banner has its state on a line of its own, and macOS says whether it shows", import.meta.path, async () => {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  window.__TAURI_INTERNALS__ = {
    async invoke(command: string, args: Record<string, unknown>) {
      calls.push({ command, args });
      return command === "banner_permission" ? "denied" : undefined;
    },
  };
  const { bannerPermission, notify, openBannerSettings } = await import("./native");
  await notify("Workspace", "Two tests added.", { workspace: "w", chat: "c" }, "finished", "Claude finished");
  expect(calls[0]?.args).toMatchObject({ title: "Workspace", subtitle: "Claude finished", body: "Two tests added." });
  expect(await bannerPermission()).toBe("denied");
  await openBannerSettings();
  expect(calls.slice(1).map((c) => [c.command, c.args])).toEqual([["banner_permission", { ask: false }], ["open_banner_settings", {}]]);
});

domTest("a browser puts the state before the text, and has no permission to repair", import.meta.path, async () => {
  const shown: [string, string | undefined][] = [];
  class Shown {
    static permission = "granted";
    constructor(title: string, options?: { body?: string }) { shown.push([title, options?.body]); }
  }
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: Shown });
  const { bannerPermission, notify } = await import("./native");
  await notify("Workspace", "Two tests added.", undefined, "finished", "Claude finished");
  await notify("Workspace", "Claude finished", undefined, "finished");
  expect(shown).toEqual([["Workspace", "Claude finished: Two tests added."], ["Workspace", "Claude finished"]]);
  expect(await bannerPermission()).toBeNull();
});
