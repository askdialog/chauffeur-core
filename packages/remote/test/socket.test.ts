import { expect, spyOn, test } from "bun:test";
import {
  generateIdentity, joinRelay, JsonChannel, peerIdFromPrivateKey, randomToken,
  RelayStream, securePairing, type Socket,
} from "../src";

class TestSocket implements Socket {
  readyState = 1;
  binaryType = "";
  onopen: Socket["onopen"] = null;
  onmessage: Socket["onmessage"] = null;
  onerror: Socket["onerror"] = null;
  onclose: Socket["onclose"] = null;
  bufferedAmount = 0;
  send(_data: string | Uint8Array) {}
  close() { this.readyState = 3; }
}

test("a one megabyte per second upload delivers a burst in order through Noise", async () => {
  const hostKey = await generateIdentity("Ed25519");
  const phoneKey = await generateIdentity("Ed25519");
  const invitation = {
    version: 1 as const, relay: "wss://relay.example", room: randomToken(16),
    phoneToken: randomToken(), hostPeerId: peerIdFromPrivateKey(hostKey).toString(),
    pairingKey: randomToken(), expiresAt: Date.now() + 60_000,
  };
  const upload = new TestSocket();
  const download = new TestSocket();
  const host = new RelayStream(upload);
  const phone = new RelayStream(download);
  let available = performance.now();
  let peak = 0;
  upload.send = (data) => {
    if (typeof data === "string") return;
    upload.bufferedAmount += data.length;
    peak = Math.max(peak, upload.bufferedAmount);
    available = Math.max(available, performance.now()) + data.length / 1000;
    setTimeout(() => {
      upload.bufferedAmount -= data.length;
      phone.receive(data.slice().buffer);
    }, available - performance.now());
  };
  download.send = (data) => {
    if (typeof data !== "string") queueMicrotask(() => host.receive(data.slice().buffer));
  };
  const [mac, mobile] = await Promise.all([
    securePairing(host, hostKey, invitation, "host"),
    securePairing(phone, phoneKey, invitation, "phone"),
  ]);
  const sender = new JsonChannel(mac.connection);
  const receiver = new JsonChannel(mobile.connection);
  const replies = ["a", "b", "c"].map(letter => letter.repeat(500_000));
  const delivered: unknown[] = [];
  receiver.onmessage = message => delivered.push(message);
  try {
    for (const reply of replies) sender.send(reply);
    for (let i = 0; i < 400 && !sender.failure && delivered.length < replies.length; i++) await Bun.sleep(10);
    expect(sender.failure).toBeNull();
    expect(upload.readyState).toBe(1);
    expect(peak).toBeLessThan(96 * 1024);
    expect(delivered).toEqual(replies);
  } finally { sender.close(); receiver.close(); }
}, 6000);

test("the upload timeout counts only time without progress", async () => {
  const socket = new TestSocket();
  const stream = new RelayStream(socket);
  const clock = spyOn(Date, "now").mockReturnValue(0);
  try {
    socket.bufferedAmount = 80_000;
    expect(stream.send(Uint8Array.of(1))).toBe(false);
    clock.mockReturnValue(12_000);
    socket.bufferedAmount -= 100;
    await Bun.sleep(40);
    clock.mockReturnValue(20_000);
    await Bun.sleep(40);
    expect(stream.status).toBe("open");
    clock.mockReturnValue(27_001);
    await Bun.sleep(40);
    expect(stream.status).toBe("aborted");
    expect(socket.readyState).toBe(3);
  } finally { clock.mockRestore(); await stream.close(); }
});

test("a socket that never says what it has queued, as on a phone, keeps sending", async () => {
  const socket = new TestSocket();
  Reflect.deleteProperty(socket, "bufferedAmount");
  const stream = new RelayStream(socket);
  try {
    expect(stream.send(Uint8Array.of(1))).toBe(true);
    expect(stream.send(new Uint8Array(200_000))).toBe(true);
  } finally { await stream.close(); }
});

async function connected() {
  const socket = new TestSocket();
  const joining = joinRelay("wss://relay.example", "room", "host", "token", () => socket, undefined, "devices");
  socket.onmessage?.({ data: '{"type":"ready"}' });
  const stream = await joining;
  return { socket, stream };
}

test("data or a pending upload buys time for a late pong, but a silent link closes in five seconds", async () => {
  const silent = await connected();
  const reading = await connected();
  const writing = await connected();
  try {
    await Bun.sleep(3000);
    reading.socket.onmessage?.({ data: new ArrayBuffer(1) });
    expect(writing.stream.send(new Uint8Array(32 * 1024))).toBe(true);
    expect(silent.stream.status).toBe("open");
    await Bun.sleep(2500);
    expect(silent.stream.status).toBe("aborted");
    expect(reading.stream.status).toBe("open");
    expect(writing.stream.status).toBe("open");
  } finally {
    for (const { socket } of [reading, writing, silent]) socket.onclose?.();
  }
}, 8000);

test("a pong queued during a four second pause beats an overdue timeout", async () => {
  const { socket, stream } = await connected();
  try {
    await Bun.sleep(2200);
    setTimeout(() => socket.onmessage?.({ data: '{"type":"pong"}' }), 3100);
    Bun.sleepSync(4000);
    await Bun.sleep(100);
    expect(stream.status).toBe("open");
  } finally { socket.onclose?.(); }
}, 8500);
