import { expect, test } from "bun:test";
import { RecentReads, reusable } from "../src/reads";
import type { JsonChannel } from "../src/channel";
import { RemoteClient } from "../src/rpc";

test("the least recent read leaves memory, and writes and refreshes never reuse results", () => {
  const reads = new RecentReads();
  for (let i = 0; i < 13; i++) reads.keep(String(i), { tag: String(i), value: i });
  expect(reads.get("0")).toBeUndefined();
  expect(reads.get("12")?.value).toBe(12);
  for (const method of ["chat.send", "events.subscribe", "workspace.seen", "inbox.set_later", "pr.merge_ready"]) {
    expect(reusable(method, {})).toBe(false);
  }
  expect(reusable("models.list", { refresh: true })).toBe(false);
});

test("old hosts need no tags and two Macs never share a response", async () => {
  const sent: { id: number; tag?: string }[] = [];
  const channel = { send: (message: { id: number }) => sent.push(message) } as unknown as JsonChannel;
  const one = new RemoteClient(channel);
  const two = new RemoteClient(channel);
  const read = async (client: RemoteClient, tag?: string) => {
    const pending = client.call("workspace.list", { include_archived: false });
    client.receive({ id: sent.at(-1)!.id, type: "result", tag, result: { workspaces: [] } });
    return pending;
  };
  await read(one, "first");
  await read(two);
  await read(two);
  await read(one);
  expect(sent.map(item => item.tag)).toEqual([undefined, undefined, undefined, "first"]);
});
