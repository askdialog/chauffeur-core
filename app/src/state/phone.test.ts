import { expect, spyOn } from "bun:test";
import type { EventEnvelope } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("the pairing page opens once for two presses, and again for a later one", import.meta.path, async () => {
  const native = await import("@/lib/native");
  const { client } = await import("./app");
  const { connectPhone } = await import("./phone");
  let keys = 0;
  spyOn(client, "call").mockImplementation((async () => ({ key: `key ${++keys}` })) as never);
  const opened = spyOn(native, "openMobileConnection").mockResolvedValue(undefined);
  await Promise.all([connectPhone(), connectPhone()]);
  expect(opened.mock.calls).toEqual([["key 1"]]);
  await connectPhone();
  expect(opened.mock.calls).toEqual([["key 1"], ["key 2"]]);
  // One that failed does not hold the next back.
  opened.mockRejectedValueOnce(new Error("no window"));
  await expect(connectPhone()).rejects.toThrow("no window");
  await connectPhone();
  expect(opened).toHaveBeenCalledTimes(4);
});

domTest("the user is told of each phone added, and of no other change of trust", import.meta.path, async () => {
  const native = await import("@/lib/native");
  const { client, startApp, useApp } = await import("./app");
  const { useToasts } = await import("./toasts");
  spyOn(client, "start").mockImplementation(() => {});
  spyOn(client, "call").mockImplementation((async () => ({})) as never);
  const subscribe = spyOn(client, "subscribe");
  const banner = spyOn(native, "sendBanner").mockResolvedValue(undefined);
  let focused = false;
  Object.defineProperty(document, "hasFocus", { value: () => focused });
  startApp();
  const announce = (event: unknown) =>
    subscribe.mock.calls[0][1]({ seq: null, ts: "2026-12-30T15:00:00Z", event: { scope: "registry", event } } as EventEnvelope);
  const told = () => useToasts.getState().toasts.map((toast) => toast.message);

  announce({ type: "remote_trust_changed" });
  expect(told()).toEqual([]);
  // Settings asks for the phones again.
  expect(useApp.getState().phoneTrust).toBe(1);
  // The pairing window is in front of the app, or another program is.
  announce({ type: "remote_trust_changed", added: "Phone …7Xk2mPqR" });
  expect(told()).toEqual([expect.stringContaining("Phone …7Xk2mPqR")]);
  expect(banner.mock.calls.map(([, text]) => text)).toEqual(told());
  focused = true;
  announce({ type: "remote_trust_changed", added: "Phone …AAAAAAAA" });
  expect(told().at(-1)).toContain("Phone …AAAAAAAA");
  expect(banner).toHaveBeenCalledTimes(1);
  // One that is not theirs is revoked from there.
  useToasts.getState().toasts.at(-1)!.action!.run();
  expect(useApp.getState().settingsOpen).toBe(true);
});
