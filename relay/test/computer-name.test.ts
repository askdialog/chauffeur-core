import { expect, test } from "bun:test";
import { MOBILE_HOST_METHODS } from "@chauffeur/protocol";
import { JsonChannel } from "@chauffeur/remote";
import { createBridge } from "../src/bridge";
import { computerName } from "../src/computer-name";

test("a Mac is called as its owner named it, and by nothing where that cannot be read", async () => {
  expect(await computerName(["/bin/echo", "Laptop"])).toBe("Laptop");
  expect(await computerName(["/bin/echo", " "], 2000, null)).toBeNull();
  expect(await computerName(["/usr/bin/false"], 2000, null)).toBeNull();
  expect(await computerName(["/no/such/command"], 2000, null)).toBeNull();
});

test("a Mac that does not say its name in time is one without a name", async () => {
  const start = performance.now();
  expect(await computerName(["/bin/sh", "-c", "echo MacBook; exec /bin/sleep 5"], 100, null)).toBeNull();
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("an approved phone may ask this Mac's name, which never reaches the daemon", async () => {
  expect([...MOBILE_HOST_METHODS]).toContain("mac.name");
  const sent: { type: string; id?: number; result?: unknown; error?: string }[] = [];
  const channel = { send: (message: never) => sent.push(message), close() {}, onmessage: (_: unknown) => {}, onclose() {}, failure: null };
  const forwarded: string[] = [];
  const bridge = createBridge(channel as unknown as JsonChannel, async () => ({ onEvent() {}, onClose() {}, close() {}, call: async (method: string) => void forwarded.push(method) }) as never, () => {}, {
    hostCall: async (method) => (method === "mac.name" ? { name: "Laptop" } : {}),
  });
  channel.onmessage({ type: "rpc", id: 1, method: "mac.name", params: {} });
  await bridge.approve();
  channel.onmessage({ type: "rpc", id: 2, method: "mac.name", params: {} });
  await Bun.sleep(10);
  expect(sent.find(({ id }) => id === 1)?.error).toBe("Approve access on your Mac first");
  expect(sent.find(({ id }) => id === 2)?.result).toEqual({ name: "Laptop" });
  expect(forwarded).toEqual([]);
  bridge.close();
});

test("Linux prefers the pretty name and falls back to the hostname without .local", async () => {
  expect(await computerName(["/bin/echo", " Studio\t "], 2000, "desk.local")).toBe("Studio");
  for (const command of [["/bin/echo", " "], ["/usr/bin/false"], ["/no/such/command"]]) {
    expect(await computerName(command, 2000, "desk.local")).toBe("desk");
  }
});
