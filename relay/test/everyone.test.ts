import { afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import { request } from "node:http";
import { randomToken } from "@chauffeur/remote";
import { EVERYONE } from "../src/accounts";
import { everyone } from "../src/mobile-access";
import type { PushMessage } from "../src/fcm";
import { startRelay, type RelayLog } from "../src/server";
import { audience, fakeGoogle, person } from "./google";

type Google = Awaited<ReturnType<typeof fakeGoogle>>;
type Device = { deviceId: string; hostToken: string; phoneToken: string };
type Role = "host" | "phone";

let google: Google;
beforeAll(async () => { google = await fakeGoogle(); });

const cleanup: (() => void)[] = [];
afterEach(() => { setSystemTime(); for (const stop of cleanup.splice(0).reverse()) stop(); });

/** A relay open to everyone, whose accounts have `limits` where they are not `EVERYONE`'s. */
function open(limits: Partial<typeof EVERYONE> = {}, options: Partial<Parameters<typeof startRelay>[0]> = {}) {
  const adminToken = randomToken();
  const relay = startRelay({ adminToken, port: 0, requireGoogle: true, mobileAccess: everyone(audience, google.keys), accounts: { ...EVERYONE, ...limits }, ...options });
  cleanup.push(() => relay.stop());
  const http = `http://127.0.0.1:${relay.server.port}`;
  const ask = async (path: string, credential: string, method = "POST", body?: object) => {
    const response = await fetch(`${http}${path}`, { method, headers: { Authorization: `Bearer ${credential}` }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.text(), retryAfter: Number(response.headers.get("Retry-After")) };
  };
  /** The Mac of the account `name`. */
  const mac = async (name: string) => {
    const token = await google.sign(person(name));
    return {
      token,
      register: (device: Device = newDevice()) => ask("/v1/devices", token, "POST", device),
      forget: (device: Device) => ask(`/v1/devices/${device.deviceId}`, token, "DELETE"),
      code: () => ask("/v1/rooms", token),
      dictate: (device: Device) => ask(`/v1/devices/${device.deviceId}/voice-session`, device.phoneToken),
      push: (device: Device, about: object = {}) => ask(`/v1/devices/${device.deviceId}/push`, device.hostToken, "POST", { token: "fcm_token_123456789", kind: "completed", language: "en", ...about }),
    };
  };
  return { relay, http, adminToken, ask, mac };
}
const newDevice = (): Device => ({ deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() });

/** One end's connection: `opened` tells whether the relay took it, `closed` its code once it ends. */
function connect(http: string, device: Device, role?: Role) {
  const socket = new WebSocket(`${http.replace("http", "ws")}/v1/devices/${device.deviceId}`);
  socket.binaryType = "arraybuffer";
  cleanup.push(() => socket.close());
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  const opened = new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => { if (role) socket.send(JSON.stringify({ role, token: role === "host" ? device.hostToken : device.phoneToken })); resolve(true); });
    socket.addEventListener("error", () => resolve(false));
  });
  const ready = new Promise<void>((resolve) => socket.addEventListener("message", (event) => { if (event.data === '{"type":"ready"}') resolve(); }));
  return { socket, opened, closed, ready };
}
/** Both ends of a device, through the relay. */
async function session(http: string, device: Device) {
  const host = connect(http, device, "host");
  const phone = connect(http, device, "phone");
  await Promise.all([host.ready, phone.ready]);
  return { host, phone };
}

test("each account has its own share of phones and of codes: past it, a code says which, and the others go on", async () => {
  const { mac } = open({ devices: 2, codes: 2 });
  const [greedy, other] = [await mac("greedy"), await mac("other")];
  const device = newDevice();
  expect((await greedy.register(device)).status).toBe(200);
  expect((await greedy.register()).status).toBe(200);
  expect(await greedy.register()).toMatchObject({ status: 429, body: "too_many_devices" });
  expect((await greedy.code()).status).toBe(201);
  expect((await greedy.code()).status).toBe(201);
  expect(await greedy.code()).toMatchObject({ status: 429, body: "too_many_codes" });
  // Renewing one that is here takes nothing more, and removing one leaves its place.
  expect((await greedy.register(device)).status).toBe(200);
  expect((await greedy.forget(device)).status).toBe(200);
  expect((await greedy.register()).status).toBe(200);
  expect((await other.register()).status).toBe(200);
  expect((await other.code()).status).toBe(201);
});

test("asking all at once gives an account no more than its share", async () => {
  const { relay, mac } = open({ devices: 2, codes: 2 });
  const account = await mac("hasty");
  const answers = await Promise.all(Array.from({ length: 16 }, (_, i) => i % 2 ? account.register() : account.code()));
  expect(answers.map(({ body }) => body).filter((body) => body.startsWith("too_many")).sort()).toEqual([...Array(6).fill("too_many_codes"), ...Array(6).fill("too_many_devices")]);
  expect(relay.usage()).toMatchObject({ devices: 2, codes: 2 });
});

test("mute connections take no more than their account's share: the door stays open to everybody else", async () => {
  const { http, mac } = open({ connections: 5 }, { maxConnections: 12 });
  const attacker = await mac("attacker");
  const devices = [newDevice(), newDevice(), newDevice()];
  for (const device of devices) await attacker.register(device);
  // Forty that never say who they are, on the three phones it registered.
  const mute = Array.from({ length: 40 }, (_, i) => connect(http, devices[i % 3]!));
  expect((await Promise.all(mute.map((one) => one.opened))).filter(Boolean)).toHaveLength(5);
  // Its Mac reads why where it can: a refused WebSocket says nothing.
  expect(await attacker.register(newDevice())).toMatchObject({ status: 429, body: "too_many_connections" });
  expect(await attacker.code()).toMatchObject({ status: 429, body: "too_many_connections" });
  const device = newDevice();
  await (await mac("honest")).register(device);
  await session(http, device);
});

test("a connection that ends leaves its place, and so does a code once it is used", async () => {
  const { relay, http, mac } = open({ connections: 6, codes: 1 });
  const account = await mac("comes and goes");
  const device = newDevice();
  await account.register(device);
  // Six at once on one phone, twice over: more than its account's share, and than a pairing's.
  for (let i = 0; i < 2; i++) {
    const mute = Array.from({ length: 6 }, () => connect(http, device));
    expect((await Promise.all(mute.map((one) => one.opened))).every(Boolean)).toBe(true);
    for (const { socket } of mute) socket.close();
    await Promise.all(mute.map((one) => one.closed));
    for (let j = 0; j < 100 && relay.usage().connections; j++) await Bun.sleep(5);
  }
  const { room, hostToken } = JSON.parse((await account.code()).body) as { room: string; hostToken: string };
  expect((await account.code()).body).toBe("too_many_codes");
  const host = new WebSocket(`${http.replace("http", "ws")}/v1/rooms/${room}`);
  await new Promise((resolve) => { host.onopen = resolve; });
  host.send(JSON.stringify({ role: "host", token: hostToken }));
  host.close();
  for (let j = 0; j < 100 && relay.usage().codes; j++) await Bun.sleep(5);
  expect((await account.code()).status).toBe(201);
});

test("a phone and its Mac are two: one pairing never holds more than a few connections, whoever made it", async () => {
  const adminToken = randomToken();
  const relay = startRelay({ adminToken, port: 0 });
  cleanup.push(() => relay.stop());
  const http = `http://127.0.0.1:${relay.server.port}`;
  const [device, other] = [newDevice(), newDevice()];
  for (const one of [device, other]) await fetch(`${http}/v1/devices`, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` }, body: JSON.stringify(one) });
  const mute = Array.from({ length: 40 }, () => connect(http, device));
  expect((await Promise.all(mute.map((one) => one.opened))).filter(Boolean)).toHaveLength(10);
  await session(http, other);
});

test("a Mac whose phone is connected renews it, whatever limit its account has reached since", async () => {
  const { http, mac } = open({ connections: 2 });
  const account = await mac("busy");
  const [device, second] = [newDevice(), newDevice()];
  await account.register(device);
  await account.register(second);
  await session(http, device);
  expect((await account.register(device)).status).toBe(200);
  // The other has nobody connected, and no connection left to come with.
  expect(await account.register(second)).toMatchObject({ status: 429, body: "too_many_connections" });
});

test("a relay that is full says so, and an account past its share is told of its share first", async () => {
  const { http, mac } = open({ devices: 1 }, { maxRooms: 2, maxConnections: 2 });
  const [first, second, third] = [await mac("first"), await mac("second"), await mac("third")];
  const [one, two] = [newDevice(), newDevice()];
  await first.register(one);
  await second.register(two);
  expect(await first.register()).toMatchObject({ status: 429, body: "too_many_devices" });
  expect(await third.register()).toMatchObject({ status: 503, body: "relay_full" });
  expect(await third.code()).toMatchObject({ status: 503, body: "relay_full" });
  await session(http, one);
  expect(await connect(http, two, "host").opened).toBe(false);
});

test("an account's notifications stop at its minute's share, then at its day's, and another's leave", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const sent: PushMessage[] = [];
  const { mac } = open({ pushesPerMinute: 2, pushesPerDay: 3 }, { push: async (message) => { sent.push(message); return "ok"; } });
  const [chatty, other] = [await mac("chatty"), await mac("other")];
  const devices = [newDevice(), newDevice(), newDevice(), newDevice()];
  for (const device of devices) await chatty.register(device);
  expect((await chatty.push(devices[0]!)).status).toBe(200);
  expect((await chatty.push(devices[1]!)).status).toBe(200);
  expect(await chatty.push(devices[2]!)).toEqual({ status: 429, body: "too_many_pushes", retryAfter: 60 });
  setSystemTime(new Date("2027-01-10T09:01:00Z"));
  expect((await chatty.push(devices[2]!)).status).toBe(200);
  expect(await chatty.push(devices[3]!)).toEqual({ status: 429, body: "too_many_pushes", retryAfter: 24 * 3600 - 60 });
  const device = newDevice();
  await other.register(device);
  expect((await other.push(device)).status).toBe(200);
  expect(sent).toHaveLength(4);
});

test("the relay sends so many notifications a minute, whoever they are for", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const { mac } = open({}, { pushesPerMinute: 2, push: async () => "ok" });
  const devices = [newDevice(), newDevice(), newDevice()];
  const accounts = await Promise.all(devices.map((_, i) => mac(`person ${i}`)));
  for (const [i, account] of accounts.entries()) await account.register(devices[i]);
  expect((await accounts[0]!.push(devices[0]!)).status).toBe(200);
  expect((await accounts[1]!.push(devices[1]!)).status).toBe(200);
  expect((await accounts[2]!.push(devices[2]!)).status).toBe(429);
  setSystemTime(new Date("2027-01-10T09:01:00Z"));
  expect((await accounts[2]!.push(devices[2]!)).status).toBe(200);
});

test("notifications whose contents all come at the last moment do not pass a limit together", async () => {
  const sent: PushMessage[] = [];
  const { http, mac } = open({ pushesPerMinute: 2 }, { push: async (message) => { sent.push(message); return "ok"; } });
  const account = await mac("patient");
  const devices = Array.from({ length: 6 }, newDevice);
  for (const device of devices) await account.register(device);
  const body = JSON.stringify({ token: "fcm_token_123456789", kind: "completed", language: "en" });
  // The relay has read who asks, and waits for what.
  const waiting = devices.map((device) => {
    const call = request(`${http}/v1/devices/${device.deviceId}/push`, { method: "POST", agent: false, headers: { Authorization: `Bearer ${device.hostToken}`, "Content-Length": body.length } });
    const status = new Promise<number>((resolve, reject) => { call.on("response", (response) => { response.resume(); resolve(response.statusCode!); }); call.on("error", reject); });
    call.flushHeaders();
    return { call, status };
  });
  await Bun.sleep(50);
  for (const { call } of waiting) call.end(body);
  expect((await Promise.all(waiting.map(({ status }) => status))).sort()).toEqual([200, 200, 429, 429, 429, 429]);
  expect(sent).toHaveLength(2);
});

test("an account that relays more than its hour's share is cut, is told why, and comes back the next hour, until its day's", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const logs: RelayLog[] = [];
  const { http, mac } = open({ bytesPerHour: 100_000, bytesPerDay: 150_000 }, { telemetry: (event) => logs.push(event) });
  const [heavy, other] = [await mac("heavy"), await mac("other")];
  const [device, second, honest] = [newDevice(), newDevice(), newDevice()];
  await heavy.register(device);
  await heavy.register(second);
  await other.register(honest);
  const [pair, idle, untouched] = [await session(http, device), await session(http, second), await session(http, honest)];
  let received = 0;
  pair.phone.socket.addEventListener("message", (event) => { if (event.data instanceof ArrayBuffer) received += event.data.byteLength; });
  for (let i = 0; i < 3; i++) pair.host.socket.send(new Uint8Array(40_000));
  await Promise.all([pair.host.closed, pair.phone.closed, idle.host.closed, idle.phone.closed]);
  expect(received).toBe(80_000);
  expect(logs.filter((event) => event.event === "forwarding_stopped").map((event) => event.reason)).toEqual(["account_data"]);
  expect(await heavy.register(device)).toEqual({ status: 429, body: "too_much_data", retryAfter: 3600 });
  expect(await heavy.code()).toMatchObject({ status: 429, body: "too_much_data" });
  expect(await connect(http, device, "host").opened).toBe(false);
  expect(untouched.phone.socket.readyState).toBe(WebSocket.OPEN);
  setSystemTime(new Date("2027-01-10T10:00:00Z"));
  // Its registration ended meanwhile, as one that is not renewed does.
  const later = await mac("heavy");
  expect((await later.register(device)).status).toBe(200);
  const again = await session(http, device);
  again.host.socket.send(new Uint8Array(40_000));
  await again.phone.closed;
  expect(await later.register(device)).toEqual({ status: 429, body: "too_much_data", retryAfter: 23 * 3600 });
});

test("a flood of tiny messages costs its account more than the bytes it carries", async () => {
  const { http, mac } = open({ bytesPerHour: 20_000 });
  const account = await mac("flood");
  const [device, second] = [newDevice(), newDevice()];
  await account.register(device);
  await account.register(second);
  const frames = await session(http, device);
  for (let i = 0; i < 50; i++) frames.host.socket.send(new Uint8Array(1));
  await frames.phone.closed;
  expect(await account.register(second)).toMatchObject({ body: "too_much_data" });
});

test("pings are counted too", async () => {
  const { http, mac } = open({ bytesPerHour: 20_000 });
  const device = newDevice();
  await (await mac("pings")).register(device);
  const { phone } = await session(http, device);
  for (let i = 0; i < 50; i++) phone.socket.send('{"type":"ping"}');
  await phone.closed;
});

test("an account that can no longer renew is out within twenty minutes, connected or not", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const { http, mac } = open();
  const device = newDevice();
  await (await mac("blocked")).register(device);
  const { host, phone } = await session(http, device);
  setSystemTime(new Date("2027-01-10T09:19:59Z"));
  const answered = new Promise((resolve) => phone.socket.addEventListener("message", resolve, { once: true }));
  phone.socket.send('{"type":"ping"}');
  await answered;
  setSystemTime(new Date("2027-01-10T09:20:00Z"));
  phone.socket.send('{"type":"ping"}');
  expect(await phone.closed).toBe(1008);
  await host.closed;
});

test("an account's dictations stop at its minute's share, then at its day's, and another's go on", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const { relay, http, mac } = open({ voicePerMinute: 2, voicePerDay: 3 }, { voice: async () => "rt_token", peerTimeoutMs: 10 * 60_000 });
  const [talker, other] = [await mac("talker"), await mac("other")];
  const devices = [newDevice(), newDevice(), newDevice()];
  for (const device of devices) { await (device === devices[2] ? other : talker).register(device); await session(http, device); }
  const [first, second, others] = devices as [Device, Device, Device];
  expect(await talker.dictate(first)).toMatchObject({ status: 200, body: "rt_token" });
  expect((await talker.dictate(second)).status).toBe(200);
  // Another phone of theirs gives them no more.
  expect(await talker.dictate(second)).toEqual({ status: 429, body: "voice_busy", retryAfter: 60 });
  expect((await other.dictate(others)).status).toBe(200);
  setSystemTime(new Date("2027-01-10T09:01:00Z"));
  expect((await talker.dictate(first)).status).toBe(200);
  expect(await talker.dictate(first)).toEqual({ status: 429, body: "voice_day", retryAfter: 24 * 3600 - 60 });
  expect((await other.dictate(others)).status).toBe(200);
  expect(relay.usage()).toMatchObject({ voiceSessions: 5, voiceSessionsToday: 5, refused: { voice_busy: 1, voice_day: 1 } });
});

test("once the relay's day of dictation is spent, everybody hears that the budget is, until the next", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  let failing = true;
  const { http, mac } = open({}, { voicePerDay: 1, voice: async () => { if (failing) throw new Error("Mistral is away"); return "rt_token"; } });
  const [first, second] = [await mac("first"), await mac("second")];
  const [one, two] = [newDevice(), newDevice()];
  await first.register(one);
  await second.register(two);
  await Promise.all([session(http, one), session(http, two)]);
  // One that never came is not counted.
  expect((await first.dictate(one)).status).toBe(502);
  failing = false;
  expect((await first.dictate(one)).status).toBe(200);
  expect(await second.dictate(two)).toEqual({ status: 503, body: "voice_budget", retryAfter: 24 * 3600 });
});

test("leaving gives an account no new day: what it used counts until then, and nothing of it is left after", async () => {
  setSystemTime(new Date("2027-01-10T09:00:00Z"));
  const { relay, mac } = open({ pushesPerDay: 1 }, { push: async () => "ok" });
  const account = await mac("again");
  const [first, second] = [newDevice(), newDevice()];
  await account.register(first);
  expect((await account.push(first)).status).toBe(200);
  await account.forget(first);
  relay.sweep();
  expect(relay.usage().accounts).toBe(1);
  await account.register(second);
  expect((await account.push(second)).body).toBe("too_many_pushes");
  await account.forget(second);
  setSystemTime(new Date("2027-01-11T09:00:00Z"));
  relay.sweep();
  expect(relay.usage().accounts).toBe(0);
});

test("the log counts what is used and refused, and names nobody", async () => {
  const logs: RelayLog[] = [];
  const { relay, http, mac } = open({ devices: 1 }, { push: async () => "ok", telemetry: (event) => logs.push(event) });
  const account = await mac("somebody");
  const device = newDevice();
  await account.register(device);
  await account.register();
  await account.code();
  await account.push(device);
  const { host, phone } = await session(http, device);
  const heard = new Promise((resolve) => phone.socket.addEventListener("message", resolve, { once: true }));
  host.socket.send(new Uint8Array(3000));
  await heard;
  const usage = relay.usage();
  expect(usage).toEqual({ accounts: 1, devices: 1, codes: 1, connections: 2, forwardedBytes: 3000, pushes: 1, voiceSessions: 0, voiceSessionsToday: 0, refused: { too_many_devices: 1 } });
  // What it did starts again at each reading; what it holds does not.
  expect(relay.usage()).toMatchObject({ accounts: 1, connections: 2, forwardedBytes: 0, pushes: 0, refused: {} });
  for (const secret of ["somebody", device.deviceId, device.hostToken, device.phoneToken]) expect(JSON.stringify([logs, usage])).not.toContain(secret);
});

test("the operator alone can see which account uses what, by the identifier to block, never its address", async () => {
  const { http, adminToken, ask, mac } = open();
  const account = await mac("somebody");
  const device = newDevice();
  await account.register(device);
  await session(http, device);
  const seen = await ask("/v1/accounts", adminToken, "GET");
  expect(JSON.parse(seen.body)).toEqual([{ account: "somebody", devices: 1, codes: 0, connections: 2, bytesToday: expect.any(Number), pushesToday: 0, voiceSessionsToday: 0 }]);
  expect(seen.body).not.toContain("gmail");
  for (const credential of [account.token, device.hostToken, ""]) expect((await ask("/v1/accounts", credential, "GET")).status).toBe(404);
});

test("the operator's own credential opens nothing on a relay for everyone", async () => {
  const { adminToken, ask } = open();
  expect((await ask("/v1/rooms", adminToken)).status).toBe(401);
  expect((await ask("/v1/devices", adminToken, "POST", newDevice())).status).toBe(401);
});

test("a request the relay cannot make sense of is answered in a word, which shows nothing of its source", async () => {
  const { relay, http } = open();
  expect(relay.server.development).toBe(false);
  const answer = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const call = request(http, { headers: { Host: "[" } }, async (response) => {
      let body = "";
      for await (const chunk of response) body += chunk;
      resolve({ status: response.statusCode, body });
    });
    call.on("error", reject);
    call.end();
  });
  expect(answer).toEqual({ status: 500, body: "Relay error" });
});
