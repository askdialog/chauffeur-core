import { afterEach, expect, test } from "bun:test";
import type { RemoteDevice, RemoteStateResult } from "@chauffeur/protocol";
import { generateIdentity, identityFromSeed, peerIdFromPrivateKey, randomToken, joinRelay, securePairing, JsonChannel, SessionManager, type ConnectionState, type RemoteClient, type ResumeConfig } from "@chauffeur/remote";
import { startRelay } from "../src/server";
import { TrustedHost } from "../src/trusted-host";
import { createBridge } from "../src/bridge";
import type { DaemonConnection } from "../src/daemon";
import { androidSocket } from "./android";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });
async function until(predicate: () => boolean, description: string) {
  for (let i = 0; i < 600; i++) { if (predicate()) return; await Bun.sleep(10); }
  throw new Error(`Timed out: ${description}`);
}

async function fixture(saveHook?: (value: ResumeConfig | null) => Promise<void>) {
  const adminToken = randomToken();
  let relay = startRelay({ adminToken, port: 0 }); cleanup.push(() => relay.stop());
  const origin = `ws://127.0.0.1:${relay.server.port}`;
  const state: RemoteStateResult = { identity_seed: Array.from(crypto.getRandomValues(new Uint8Array(32))), devices: [] };
  const methods: string[] = [];
  const connect = async (): Promise<DaemonConnection> => {
    const connection: DaemonConnection = {
      onEvent: () => {}, onClose: () => {}, close: () => {},
      async call(method, raw) {
        methods.push(method);
        const params = raw as any;
        if (method === "remote.state") return structuredClone(state);
        if (method === "remote.approve") {
          const device: RemoteDevice = { info: { id: randomToken(16), peer_id: params.peer_id, name: params.name, relay: params.relay, created_at: new Date().toISOString() }, host_token: randomToken(), phone_token: randomToken(), secret: randomToken() };
          state.devices.push(device); return structuredClone(device);
        }
        if (method === "remote.revoke") { state.devices = state.devices.filter((device) => device.info.id !== params.device_id); return {}; }
        if (method === "remote.check") {
          const device = state.devices.find((device) => device.info.id === params.device_id);
          if (!device) throw new Error("Device is no longer authorized"); return device.info;
        }
        if (method === "workspace.list") return { workspaces: [{ id: "w", title: "Mobile test", description: "x".repeat(3000) }] };
        return {};
      },
    };
    return connection;
  };
  const hostOptions = { relay: origin, adminToken, connect };
  let host = new TrustedHost(hostOptions); host.start(); cleanup.push(() => host.stop());
  const hostKey = await host.hostIdentity();
  const phoneKey = await generateIdentity("Ed25519");
  let saved: ResumeConfig | null = null;
  const states: ConnectionState[] = [];
  let active: RemoteClient | undefined;
  const makeManager = () => {
    const manager = new SessionManager({ identity: async () => phoneKey, load: async () => saved,
      save: async (value) => { await saveHook?.(value); saved = value; },
      onState: (value) => states.push(value), onClient: (value) => { active = value; }, retryDelay: () => 25 });
    cleanup.push(() => manager.shutdown()); return manager;
  };
  let manager = makeManager(); await manager.start();
  async function pair() {
    const response = await fetch(`http://127.0.0.1:${relay.server.port}/v1/rooms`, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
    const room = await response.json() as { room: string; phoneToken: string; hostToken: string; expiresAt: number };
    const invitation = { version: 1 as const, relay: origin, room: room.room, phoneToken: room.phoneToken, hostPeerId: peerIdFromPrivateKey(hostKey).toString(), pairingKey: randomToken(), expiresAt: room.expiresAt };
    const hostConnecting = joinRelay(origin, room.room, "host", room.hostToken);
    manager.pair(JSON.stringify(invitation));
    const hostRaw = await hostConnecting;
    const secured = await securePairing(hostRaw, hostKey, invitation, "host");
    const channel = new JsonChannel(secured.connection, "host"); cleanup.push(() => channel.close());
    const bridge = createBridge(channel, connect);
    await until(() => states.at(-1)?.status === "approval", "phone asks for Mac approval");
    expect(saved).toBeNull();
    const profile = await host.approve(secured.remotePeer.toString(), "Pixel");
    await bridge.approve({ resume: profile });
    return profile;
  }
  return {
    pair, states, methods, state, get saved() { return saved; }, get active() { return active; }, get manager() { return manager; },
    restartRelay: () => { const port = relay.server.port!; relay.stop(); relay = startRelay({ adminToken, port }); },
    stopRelay: () => { const port = relay.server.port!; relay.stop(); return () => { relay = startRelay({ adminToken, port }); }; },
    restartHost: () => { host.stop(); host = new TrustedHost(hostOptions); host.start(); },
    stopHost: () => { host.stop(); return () => { host = new TrustedHost(hostOptions); host.start(); }; },
    restartPhone: async () => { manager.shutdown(); manager = makeManager(); await manager.start(); },
    health: () => host.health(),
    revoke: (id: string) => host.revoke(id),
  };
}

test("the daemon gets only the reason and duration once per ended session", async () => {
  const f = await fixture();
  await f.pair();
  await until(() => f.states.at(-1)?.status === "authorized", "phone connected");
  f.restartRelay();
  const sessions: { reason: string; durationMs: number }[] = [];
  await until(() => {
    sessions.push(...f.health().endedSessions);
    return sessions.length > 0;
  }, "phone disconnected");
  expect(sessions).toEqual([{ reason: "stream_RelayDisconnected", durationMs: expect.any(Number) }]);
  expect(f.health().endedSessions).toEqual([]);
}, 10_000);

test("the host reports no error when the phone goes into the background", async () => {
  const f = await fixture();
  await f.pair();
  await until(() => f.health().connectedDevices === 1, "phone connected");
  await until(() => f.states.at(-1)?.status === "authorized", "phone authorized");
  f.manager.setForeground(false);
  const sessions: unknown[] = [];
  await until(() => {
    const health = f.health();
    sessions.push(...health.endedSessions);
    return health.connectedDevices === 0;
  }, "phone disconnected");
  expect(sessions).toEqual([]);
}, 10_000);

test("pairs once, reconnects after host/phone restarts and foregrounding, then revokes", async () => {
  const f = await fixture(); const profile = await f.pair();
  await until(() => f.states.at(-1)?.status === "authorized", "durable connection authorized");
  expect(f.saved).toEqual(profile);
  expect(JSON.stringify(f.states)).not.toContain(profile.secret);
  expect((await f.active!.call("workspace.list", { include_archived: false })).workspaces[0].title).toBe("Mobile test");
  const count = f.states.filter((state) => state.status === "authorized").length;
  f.restartHost();
  await until(() => f.states.filter((state) => state.status === "authorized").length > count, "host restart reconnects without QR");
  f.manager.setForeground(false); expect(f.active).toBeUndefined();
  f.manager.setForeground(true);
  await until(() => f.states.at(-1)?.status === "authorized", "foreground reconnects");
  await f.restartPhone();
  await until(() => f.states.at(-1)?.status === "authorized", "phone restart restores saved Mac");
  expect(f.methods.filter((method) => method === "remote.approve")).toHaveLength(1);
  await f.revoke(profile.deviceId);
  await until(() => f.saved === null && f.states.at(-1)?.status === "unpaired", "revocation forgets the authenticated Mac");
  expect(f.active).toBeUndefined();
  expect(f.state.devices).toHaveLength(0);
}, 20_000);

test("forgetting while the initial grant is being saved cannot restore a forgotten Mac", async () => {
  let release = () => {}; let saving = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = await fixture(async (value) => { if (value) { saving = true; await gate; } });
  await f.pair();
  await until(() => saving, "saving initial grant");
  const forgotten = f.manager.forget(); release(); await forgotten;
  await Bun.sleep(100);
  expect(f.saved).toBeNull(); expect(f.active).toBeUndefined(); expect(f.states.at(-1)?.status).toBe("unpaired");
}, 10_000);

test("reports an incompatible daemon without deleting trust, then recovers after an update", async () => {
  let compatible = false;
  const methods: string[] = [];
  const host = new TrustedHost({ relay: "ws://127.0.0.1:41240", adminToken: randomToken(), connect: async () => ({
    onEvent: () => {}, onClose: () => {}, close: () => {},
    call: async (method) => {
      methods.push(method);
      if (!compatible) throw new Error("unknown variant `remote.state`");
      return { identity_seed: Array.from(new Uint8Array(32).fill(7)), devices: [] };
    },
  }) });
  cleanup.push(() => host.stop()); host.start();
  await until(() => Boolean(host.availabilityError()?.includes("does not support mobile pairing")), "incompatible daemon is reported");
  expect(host.availabilityError()).toContain("does not support mobile pairing");
  expect(methods.every((method) => method === "remote.state")).toBe(true);
  compatible = true;
  await until(() => host.availabilityError() === null, "updated daemon recovers automatically");
  expect(await host.hostIdentity()).toBeDefined();
});


test("a dropped relay connection resumes automatically with saved trust and no new approval", async () => {
  const f = await fixture(); const profile = await f.pair();
  await until(() => f.states.at(-1)?.status === "authorized", "first durable session");
  const before = f.states.filter(state => state.status === "authorized").length;
  f.restartRelay();
  await until(() => f.states.filter(state => state.status === "authorized").length > before, "automatic resume after transport loss");
  expect(f.saved).toEqual(profile);
  expect(f.methods.filter(method => method === "remote.approve")).toHaveLength(1);
  expect((await f.active!.call("workspace.list", { include_archived: false })).workspaces).toHaveLength(1);
}, 15_000);

function fakeDaemon() {
  const state: RemoteStateResult = { identity_seed: Array.from(new Uint8Array(32).fill(3)), devices: [] };
  const calls: string[] = [];
  const connections: DaemonConnection[] = [];
  let reachable = true;
  const connect = async (): Promise<DaemonConnection> => {
    if (!reachable) throw new Error("Cannot connect to Chauffeur on this Mac");
    const connection: DaemonConnection = {
      onEvent: () => {}, onClose: () => {}, close: () => {},
      async call(method) {
        calls.push(method);
        if (method === "remote.state") return structuredClone(state);
        if (method === "events.subscribe") return { subscription: "s" };
        return {};
      },
    };
    connections.push(connection); return connection;
  };
  const tell = () => connections.at(-1)!.onEvent({ method: "event", params: { envelope: { seq: null, ts: "", event: { scope: "registry", event: { type: "remote_trust_changed" } } } } });
  const reads = () => calls.filter((method) => method === "remote.state").length;
  return { state, connect, tell, reads, connections, set reachable(value: boolean) { reachable = value; } };
}

test("the host reads the daemon's trust again when it says it changed, not every second", async () => {
  const daemon = fakeDaemon();
  const host = new TrustedHost({ relay: "ws://127.0.0.1:41240", adminToken: randomToken(), connect: daemon.connect });
  cleanup.push(() => host.stop()); host.start();
  const identity = await host.hostIdentity();
  await until(() => host.availabilityError() === null, "host ready");
  const settled = daemon.reads();
  await Bun.sleep(2500);
  expect(daemon.reads()).toBe(settled);
  daemon.state.devices.push({ info: { id: "d1", peer_id: "p", name: "Pixel", relay: "wss://elsewhere.example", created_at: new Date().toISOString() }, host_token: "h", phone_token: "p", secret: "s" });
  daemon.tell();
  await until(() => host.publicDevices().length === 1, "an approval made elsewhere shows at once");
  expect(daemon.reads()).toBe(settled + 1);
  expect(await host.hostIdentity()).toBe(identity);
}, 10_000);

test("the host comes back within seconds after the daemon restarts", async () => {
  const daemon = fakeDaemon();
  const host = new TrustedHost({ relay: "ws://127.0.0.1:41240", adminToken: randomToken(), connect: daemon.connect });
  cleanup.push(() => host.stop()); host.start();
  await until(() => host.availabilityError() === null, "host ready");
  daemon.reachable = false;
  daemon.connections.at(-1)!.onClose();
  await until(() => Boolean(host.availabilityError()?.includes("Cannot reach the Chauffeur daemon")), "daemon loss is reported");
  await Bun.sleep(1500);
  daemon.reachable = true;
  await until(() => host.availabilityError() === null, "host reconnects to the restarted daemon");
  expect(daemon.connections.length).toBe(2);
}, 10_000);

test("host health reports a device refused by the relay until registration succeeds", async () => {
  const { audience, fakeGoogle, person } = await import("./google");
  const { everyone } = await import("../src/mobile-access");
  const { EVERYONE } = await import("../src/accounts");
  const google = await fakeGoogle();
  const token = await google.sign(person("phone"));
  const limits = { ...EVERYONE, devices: 0 };
  const relay = startRelay({ adminToken: randomToken(), port: 0, requireGoogle: true,
    mobileAccess: everyone(audience, google.keys), accounts: limits });
  cleanup.push(() => relay.stop());
  const origin = `ws://127.0.0.1:${relay.server.port}`;
  const peer = peerIdFromPrivateKey(await generateIdentity("Ed25519")).toString();
  const device = { info: { id: randomToken(16), peer_id: peer, name: "Phone", relay: origin, created_at: new Date().toISOString() },
    host_token: randomToken(), phone_token: randomToken(), secret: randomToken() };
  const state = { identity_seed: Array.from(crypto.getRandomValues(new Uint8Array(32))), devices: [device] };
  const host = new TrustedHost({ relay: origin, credential: () => token, connect: async () => ({
    onEvent() {}, onClose() {}, close() {}, async call(method) { return method === "remote.state" ? state : {}; },
  }) });
  cleanup.push(() => host.stop());
  host.start();
  await until(() => host.health().refused === "too_many_devices", "refused");
  limits.devices = 1;
  await until(() => host.health().refused === null, "accepted");
});

/** Since when it is asked: how long `f`'s phone takes to be connected. */
async function connects(f: Awaited<ReturnType<typeof fixture>>) {
  const began = performance.now();
  await until(() => f.states.at(-1)?.status === "authorized", "phone connected");
  return performance.now() - began;
}

test("a phone that comes back at once finds its Mac there", async () => {
  const f = await fixture(); await f.pair();
  await connects(f);
  await Bun.sleep(300);
  for (let visit = 0; visit < 3; visit++) {
    f.manager.setForeground(false);
    f.manager.setForeground(true);
    // It used to be away for a second after each session.
    expect(await connects(f)).toBeLessThan(950);
  }
}, 10_000);

test("an attempt given up while it connects never takes the place of the next one", async () => {
  const f = await fixture(); await f.pair();
  await connects(f);
  f.manager.setForeground(false);
  const native = globalThis.WebSocket;
  Object.assign(globalThis, { WebSocket: androidSocket(200) });
  cleanup.push(() => Object.assign(globalThis, { WebSocket: native }));
  await Bun.sleep(400);
  f.manager.setForeground(true);
  await Bun.sleep(50);
  f.manager.setForeground(false);
  await Bun.sleep(100);
  f.manager.setForeground(true);
  expect(await connects(f)).toBeLessThan(1500);
  // The first attempt has opened by now: it did not cut the session either.
  await Bun.sleep(500);
  expect(f.states.at(-1)?.status).toBe("authorized");
  expect(f.states.filter((state) => state.status === "authorized")).toHaveLength(2);
}, 10_000);

test("a phone waits at the relay for a Mac that is away, says so, and has it the moment it is back", async () => {
  const f = await fixture(); await f.pair();
  await connects(f);
  const startHost = f.stopHost();
  await until(() => f.states.at(-1)?.missing === "mac", "the phone says that its Mac is away");
  const said = f.states.length;
  // Longer than any step of an attempt may take: it is still the same one that waits.
  await Bun.sleep(10_500);
  expect(f.states).toHaveLength(said);
  startHost();
  // In the attempt that waits: the next one would only come seconds later.
  const { length } = f.states;
  await connects(f);
  expect(f.states.slice(length).map((state) => state.status)).toEqual(["authorized"]);
  expect(f.states.at(-1)?.missing).toBeNull();
}, 15_000);

test("a phone tells a relay it cannot reach from a Mac the relay does not know", async () => {
  const f = await fixture(); await f.pair();
  await connects(f);
  const startHost = f.stopHost();
  const startAgain = f.stopRelay();
  await until(() => f.states.at(-1)?.missing === "relay", "the phone says that it reaches nothing");
  startAgain();
  await until(() => f.states.at(-1)?.missing === "mac", "the relay answers, without this phone's Mac");
  startHost();
  await connects(f);
}, 10_000);

test("the daemon hears how long a phone wanted its Mac, and in how many attempts", async () => {
  const f = await fixture(); await f.pair();
  await connects(f);
  await until(() => f.health().startedSessions.length > 0, "first session told");
  const startAgain = f.stopRelay();
  await Bun.sleep(300);
  startAgain();
  await connects(f);
  let session: { waitedMs: number; attempts: number } | undefined;
  await until(() => Boolean(session = f.health().startedSessions[0]), "second session told");
  expect(session!.attempts).toBeGreaterThan(1);
  expect(session!.waitedMs).toBeGreaterThan(250);
  expect(session!.waitedMs).toBeLessThan(10_000);
}, 15_000);

test("a relay that stops gets its Macs back spread out, not all at once", async () => {
  const adminToken = randomToken();
  const joined: number[] = [];
  const start = (port: number) => startRelay({ adminToken, port, telemetry: ({ event }) => { if (event === "role_authenticated") joined.push(performance.now()); } });
  let relay = start(0); cleanup.push(() => relay.stop());
  const port = relay.server.port!;
  const origin = `ws://127.0.0.1:${port}`;
  const peer = peerIdFromPrivateKey(await generateIdentity("Ed25519")).toString();
  const devices = Array.from({ length: 12 }, () => ({ info: { id: randomToken(16), peer_id: peer, name: "Phone", relay: origin, created_at: new Date().toISOString() },
    host_token: randomToken(), phone_token: randomToken(), secret: randomToken() }));
  const host = new TrustedHost({ relay: origin, adminToken, connect: async () => ({
    onEvent() {}, onClose() {}, close() {},
    async call(method) { return method === "remote.state" ? { identity_seed: Array.from(new Uint8Array(32).fill(5)), devices } : { subscription: "s" }; },
  }) });
  cleanup.push(() => host.stop()); host.start();
  await until(() => joined.length === devices.length, "all wait at the relay");
  // Long enough for the relay to be one that held them.
  await Bun.sleep(2_100);
  joined.length = 0;
  relay.stop(); relay = start(port);
  await until(() => joined.length === devices.length, "all are back");
  expect(joined.at(-1)! - joined[0]!).toBeGreaterThan(500);
}, 15_000);

test("a trusted host confirms an unchanged list without replacing its object", async () => {
  const f = await fixture();
  await f.pair();
  await until(() => f.states.at(-1)?.status === "authorized", "phone paired");
  await f.restartPhone();
  await until(() => !!f.active, "phone rejoined the trusted host");
  const read = () => f.active!.call("workspace.list", { include_archived: false });
  const first = await read();
  expect(await read()).toBe(first);
  expect(f.methods.filter(method => method === "workspace.list")).toHaveLength(2);
}, 15000);
