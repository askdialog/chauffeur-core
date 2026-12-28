import { deflateRawSync } from "node:zlib";
import { expect, test } from "bun:test";
import { AbstractMessageStream } from "@libp2p/utils";
import type { Uint8ArrayList } from "uint8arraylist";
import { JsonChannel } from "../src/channel";
import { silentLog } from "../src/log";
class Stream extends AbstractMessageStream {
  frames: Uint8Array[] = [];
  constructor() { super({ log: silentLog }); }
  sendData(data: Uint8ArrayList) { this.frames.push(data.subarray().slice()); return { sentBytes: data.byteLength, canSendMore: true }; }
  sendReset() {} sendPause() {} sendResume() {}
  async close() { this.onTransportClosed(); }
}
test("framed JSON survives every byte boundary", async () => {
  const sending = new Stream(); const sender = new JsonChannel(sending);
  sender.send({ type: "approval_required" }); sender.send({ type: "result", value: "été 🛠️" });
  for (let i = 0; i < 100 && sending.frames.length < 2; i++) await Bun.sleep(1);
  const receiving = new Stream(); const receiver = new JsonChannel(receiving);
  const messages: unknown[] = []; receiver.onmessage = (message) => messages.push(message);
  for (const frame of sending.frames) for (const byte of frame) receiving.onData(Uint8Array.of(byte));
  expect(messages).toEqual([{ type: "approval_required" }, { type: "result", value: "été 🛠️" }]);
  expect(receiver.failure).toBeNull(); sender.close(); receiver.close();
});
test("rejects a length exceeding the bounded application frame", () => {
  const receiving = new Stream(); const receiver = new JsonChannel(receiving);
  receiving.onData(Uint8Array.of(127, 255, 255, 255));
  expect(receiver.failure).toBe("channel_frame");
});

function frame(message: unknown) {
  const body = new TextEncoder().encode(JSON.stringify(message));
  const bytes = new Uint8Array(body.length + 4);
  new DataView(bytes.buffer).setUint32(0, body.length);
  bytes.set(body, 4);
  return bytes;
}

test("a phone sends no receipts to an older host, even for large replies", () => {
  const stream = new Stream();
  const phone = new JsonChannel(stream);
  const messages: unknown[] = [];
  phone.onmessage = message => messages.push(message);
  const reply = { type: "result", result: "x".repeat(300_000) };
  stream.onData(frame(reply));
  expect(messages).toEqual([reply]);
  expect(stream.frames).toHaveLength(0);
  phone.close();
});

test("a host hears of a stream that closed before its session began", async () => {
  const stream = new Stream();
  await stream.close();
  const host = new JsonChannel(stream, "host");
  let ends = 0;
  host.onclose = () => { ends++; };
  await Bun.sleep(0);
  expect(ends).toBe(1);
  expect(stream.frames).toHaveLength(0);
});

test("an older phone can ignore the announcement and read beyond the window", async () => {
  const stream = new Stream();
  const host = new JsonChannel(stream, "host");
  await Bun.sleep(0);
  const reply = { type: "result", result: "y".repeat(300_000) };
  host.send(reply);
  const expected = frame(reply);
  for (let i = 0; i < 100 && stream.frames.at(-1)?.length !== expected.length % 16384; i++) await Bun.sleep(5);
  expect(stream.frames.shift()).toEqual(frame({ type: "channel_window" }));
  expect(Buffer.concat(stream.frames).equals(expected)).toBe(true);
  host.close();
});

test("only cumulative receipts for sent bytes reopen a full window", async () => {
  const stream = new Stream();
  const host = new JsonChannel(stream, "host");
  const messages: unknown[] = [];
  host.onmessage = message => messages.push(message);
  await Bun.sleep(0);
  const start = stream.frames[0].length;
  const receipt = (bytes: number) => stream.onData(frame({ type: "channel_receipt", bytes }));
  const sent = () => stream.frames.reduce((total, chunk) => total + chunk.length, 0);
  receipt(start);
  host.send("x".repeat(500_000));
  const limit = start + 128 * 1024;
  for (let i = 0; i < 100 && sent() < limit; i++) await Bun.sleep(5);
  receipt(limit + 1);
  receipt(start);
  await Bun.sleep(20);
  expect(sent()).toBe(limit);
  receipt(start + 70_000);
  receipt(start + 32_000);
  for (let i = 0; i < 100 && sent() < limit + 70_000; i++) await Bun.sleep(5);
  expect(sent()).toBe(limit + 70_000);
  expect(messages).toHaveLength(0);
  host.close();
});

test("eight maximum replies fit while a continuous backlog still closes the channel", () => {
  const host = new JsonChannel(new Stream(), "host");
  const reply = "x".repeat(900 * 1024 - 2);
  for (let i = 0; i < 8; i++) host.send(reply);
  expect(host.failure).toBeNull();
  expect(() => { for (let i = 0; i < 8; i++) host.send(reply); }).toThrow("too slow");
  expect(host.failure).toBe("channel_queue_full");
});

const list = { type: "result", id: 1, result: { workspaces: Array.from({ length: 200 }, (_, i) => ({ id: `workspace-${i}`, title: `Été ${i} 🛠️`, state: "ready" })) } };
/** What `host` sends of these messages, once the phone it speaks to said that it inflates. */
async function deflatedFrames(...messages: unknown[]) {
  const stream = new Stream();
  const host = new JsonChannel(stream, "host");
  await Bun.sleep(0);
  stream.frames = [];
  host.deflate = (body) => deflateRawSync(body);
  for (const message of messages) host.send(message);
  await Bun.sleep(60);
  host.close();
  return Buffer.concat(stream.frames);
}

test("a large message goes deflated and a short one as it is, across every byte boundary", async () => {
  const short = { type: "event", event: "text" };
  const sent = await deflatedFrames(short, list, short);
  expect(sent.length).toBeLessThan(frame(list).length / 5);
  expect(sent.subarray(0, frame(short).length)).toEqual(Buffer.from(frame(short)));
  const stream = new Stream();
  const phone = new JsonChannel(stream);
  const messages: unknown[] = [];
  phone.onmessage = (message) => messages.push(message);
  for (const byte of sent) stream.onData(Uint8Array.of(byte));
  expect([messages, phone.failure]).toEqual([[short, list, short], null]);
  phone.close();
});

test("a deflated message that is not what it says ends the session, and a Mac takes none", async () => {
  const sent = await deflatedFrames(list);
  const wrong = (size: number) => { const bytes = Buffer.from(sent); bytes.writeUInt32BE(size, 4); return bytes; };
  const real = sent.readUInt32BE(4);
  for (const [role, bytes, failure] of [
    ["phone", sent, null],
    ["phone", wrong(real - 1), "channel_json"],
    ["phone", wrong(real + 1), "channel_json"],
    ["phone", wrong(0), "channel_json"],
    ["phone", wrong(1024 * 1024 + 1), "channel_json"],
    // Cut there, it would still read as a message.
    ["phone", Buffer.concat([Uint8Array.of(128, 0, 0, deflateRawSync("12345").length + 4, 0, 0, 0, 4), deflateRawSync("12345")]), "channel_json"],
    ["host", sent, "channel_frame"],
  ] as const) {
    const stream = new Stream();
    const channel = new JsonChannel(stream, role);
    stream.onData(new Uint8Array(bytes));
    expect(channel.failure).toBe(failure);
    channel.close();
  }
});
