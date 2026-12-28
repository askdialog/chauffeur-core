import { expect, test } from "bun:test";
import { MOBILE_HOST_METHODS } from "@chauffeur/protocol";
import { JsonChannel } from "@chauffeur/remote";
import { createBridge } from "../src/bridge";
import { macName } from "../src/mac-name";

test("a Mac is called as its owner named it, and by nothing where that cannot be read", async () => {
  expect(await macName(["/bin/echo", "MacBook Pro de Nadia"])).toBe("MacBook Pro de Nadia");
  expect(await macName(["/bin/echo", " "])).toBeNull();
  expect(await macName(["/usr/bin/false"])).toBeNull();
  expect(await macName(["/no/such/command"])).toBeNull();
});

test("a Mac that does not say its name in time is one without a name", async () => {
  const start = performance.now();
  expect(await macName(["/bin/sh", "-c", "echo MacBook; exec /bin/sleep 5"], 100)).toBeNull();
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("an approved phone may ask this Mac's name, which never reaches the daemon", async () => {
  expect([...MOBILE_HOST_METHODS]).toContain("mac.name");
  const sent: { type: string; id?: number; result?: unknown; error?: string }[] = [];
  const channel = { send: (message: never) => sent.push(message), close() {}, onmessage: (_: unknown) => {}, onclose() {}, failure: null };
  const forwarded: string[] = [];
  const bridge = createBridge(channel as unknown as JsonChannel, async () => ({ onEvent() {}, onClose() {}, close() {}, call: async (method: string) => void forwarded.push(method) }) as never, () => {}, {
    hostCall: async (method) => (method === "mac.name" ? { name: "MacBook Pro de Nadia" } : {}),
  });
  channel.onmessage({ type: "rpc", id: 1, method: "mac.name", params: {} });
  await bridge.approve();
  channel.onmessage({ type: "rpc", id: 2, method: "mac.name", params: {} });
  await Bun.sleep(10);
  expect(sent.find(({ id }) => id === 1)?.error).toBe("Approve access on your Mac first");
  expect(sent.find(({ id }) => id === 2)?.result).toEqual({ name: "MacBook Pro de Nadia" });
  expect(forwarded).toEqual([]);
  bridge.close();
});
