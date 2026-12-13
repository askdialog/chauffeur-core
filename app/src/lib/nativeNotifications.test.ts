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
