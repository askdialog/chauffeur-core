import type { RemoteDevice, RemoteDeviceInfo, RemoteStateResult } from "@chauffeur/protocol";
import { identityFromSeed, peerIdFromPrivateKey, parseResume, relayUrl, joinRelay, secureResume, JsonChannel, type ResumeConfig } from "@chauffeur/remote";
import { connectDaemon, connectPhone, type DaemonConnection } from "./daemon";
import { PushObserver } from "./push-observer";
import { createBridge } from "./bridge";
import { checkRelay, RelayError } from "./relay-response";
import { macName } from "./mac-name";

type Options = { relay: string; connect?: () => Promise<DaemonConnection> } &
  ({ adminToken: string; credential?: never } | { credential: () => string | undefined; adminToken?: never });
type Slot = { stop: (reason?: "revoked") => Promise<void>; device: RemoteDevice; connected: boolean };

// The daemon says when trust changes (`remote_trust_changed`): this poll only covers an event
// lost to a lagging subscription, or a daemon too old to send it.
const SAFETY_POLL_MS = 60_000;
// While the daemon is unreachable (restarting, updating), come back within a few seconds.
const RETRY_MAX_MS = 4_000;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

/** An idle phone is expected: immediately start the next wait. */
export async function waitForPhone<T>(joining: Promise<T>, signal: AbortSignal) {
  try { return await joining; }
  catch (error) { if (signal.aborted) return null; throw error; }
}

// Private local companion. Only chauffeurd persists identities and device grants.
// This module must never be included in the deployed opaque relay entry point.
export class TrustedHost {
  private control?: DaemonConnection;
  private push?: PushObserver;
  private pushStarted = false;
  private identity?: Parameters<typeof peerIdFromPrivateKey>[0];
  private seed?: string;
  private devices: RemoteDevice[] = [];
  private slots = new Map<string, Slot>();
  private refused = new Map<string, RelayError>();
  private endedSessions: { reason: string; durationMs: number }[] = [];
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<void>;
  private queued?: Promise<void>;
  private polling = false;
  private pollAgain = false;
  private failures = 0;
  private unavailable: string | null = "Connecting to the Chauffeur daemon…";
  constructor(private options: Options) { relayUrl(options.relay); }

  start() { void this.poll(); }
  private async poll() {
    this.polling = true; this.pollAgain = false;
    let delay = SAFETY_POLL_MS;
    try { await this.refresh(); this.unavailable = null; this.failures = 0; }
    catch (error) {
      const incompatible = error instanceof Error && /unknown variant [`']remote\.state|method not found/i.test(error.message);
      this.unavailable = incompatible
        ? "This Chauffeur daemon does not support mobile pairing. Install the mobile-enabled build; your saved pairing has not been erased."
        : "Cannot reach the Chauffeur daemon. Keep Chauffeur running on this Mac.";
      delay = Math.min(RETRY_MAX_MS, 500 * 2 ** this.failures++);
    }
    this.polling = false;
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.poll(), this.pollAgain && this.failures === 0 ? 0 : delay);
  }
  /** Reads the daemon's trust now rather than at the next poll: it changed, or the connection closed. */
  private wake() {
    if (this.stopped) return;
    if (this.polling) { this.pollAgain = true; return; }
    clearTimeout(this.timer); void this.poll();
  }
  stop() {
    this.stopped = true; clearTimeout(this.timer);
    for (const slot of this.slots.values()) slot.stop();
    this.push?.stop(); this.slots.clear(); this.control?.close(); this.control = undefined;
  }
  publicDevices(): (RemoteDeviceInfo & { connected: boolean })[] {
    return this.devices.map((device) => ({ ...device.info, connected: this.slots.get(device.info.id)?.connected ?? false }));
  }
  health() {
    const error = [...this.refused.values()].at(-1);
    return { daemonAvailable: !this.unavailable, connectedDevices: this.publicDevices().filter(d => d.connected).length,
      endedSessions: this.endedSessions.splice(0),
      refused: error?.refused ?? null, retryAt: error?.retryAt };
  }
  availabilityError() { return this.unavailable; }
  async hostIdentity() { await this.refresh(); if (!this.identity) throw new Error("Update or start the Chauffeur daemon"); return this.identity; }
  async approve(peer: string, name: string): Promise<ResumeConfig> {
    await this.refresh();
    const device = await this.control!.call("remote.approve", { peer_id: peer, name, relay: this.options.relay }) as RemoteDevice;
    await this.register(device);
    await this.refresh();
    return this.profile(device);
  }
  async revoke(id: string) {
    await this.refresh();
    await this.control!.call("remote.revoke", { device_id: id });
    await this.slots.get(id)?.stop("revoked"); this.slots.delete(id);
    await this.registerRequest(`/v1/devices/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
    await this.refresh();
  }
  private profile(device: RemoteDevice) {
    return parseResume({ version: 1, relay: device.info.relay, deviceId: device.info.id, phoneToken: device.phone_token, hostPeerId: peerIdFromPrivateKey(this.identity!).toString(), phonePeerId: device.info.peer_id, secret: device.secret });
  }
  private async registerRequest(path: string, method: string, body?: unknown) {
    const url = new URL(this.options.relay); url.protocol = url.protocol === "wss:" ? "https:" : "http:"; url.pathname = path;
    const token = this.options.credential?.() ?? this.options.adminToken;
    if (!token) throw new Error("Mobile access is unavailable. Check your Google sign-in.");
    const response = await fetch(url, { method, redirect: "error", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    await checkRelay(response);
  }
  private async register(device: RemoteDevice) {
    const id = device.info.id;
    try {
      await this.registerRequest("/v1/devices", "POST", { deviceId: id, hostToken: device.host_token, phoneToken: device.phone_token });
      this.refused.delete(id);
    } catch (error) {
      if (this.devices.some(d => d.info.id === id)) {
        this.refused.set(id, error instanceof RelayError ? error : new RelayError("sign_in_unchecked"));
      }
      throw error;
    }
  }
  // Resolves once a read that started after this call ended: a read already under way may
  // predate the change the caller just made (an approval), so the caller waits for the next one.
  private refresh(): Promise<void> {
    if (this.queued) return this.queued;
    const read = () => this.refreshing = this.readState().finally(() => { this.refreshing = undefined; });
    if (!this.refreshing) return read();
    return this.queued = this.refreshing.catch(() => {}).then(() => { this.queued = undefined; return read(); });
  }
  private async readState() {
    if (this.stopped) throw new Error("Host stopped");
    if (!this.control) {
      const connection = await (this.options.connect ?? connectDaemon)();
      if (this.stopped) { connection.close(); return; }
      this.control = connection;
      this.push = new PushObserver(connection, () => this.devices, id => this.slots.get(id)?.connected ?? false);
      connection.onClose = () => {
        if (this.control !== connection) return;
        this.control = undefined; this.push?.stop(); this.pushStarted = false;
        for (const slot of this.slots.values()) slot.stop(); this.slots.clear();
        this.wake();
      };
    }
    const state = await this.control.call("remote.state", {}) as RemoteStateResult;
    if (this.stopped) return;
    const seed = state.identity_seed.join(",");
    if (seed !== this.seed) {
      const identity = await identityFromSeed("Ed25519", Uint8Array.from(state.identity_seed));
      if (this.stopped) return;
      // A new host identity: every session was secured with the old one.
      if (this.identity) { for (const slot of this.slots.values()) slot.stop(); this.slots.clear(); }
      this.identity = identity; this.seed = seed;
    }
    this.devices = state.devices;
    for (const id of this.refused.keys()) if (!this.devices.some(d => d.info.id === id)) this.refused.delete(id);
    if (!this.pushStarted && this.push) {
      try { await this.push.start(() => this.wake()); this.pushStarted = true; }
      catch(error) { this.control?.close(); throw error; }
    }
    for (const [id, slot] of this.slots) if (!state.devices.some((device) => device.info.id === id)) {
      await slot.stop("revoked"); this.slots.delete(id);
      void this.registerRequest(`/v1/devices/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
    }
    for (const device of state.devices) if (device.info.relay === this.options.relay && !this.slots.has(device.info.id)) this.follow(device);
  }
  private follow(device: RemoteDevice) {
    const controller = new AbortController();
    let close = () => {};
    let notifyRevoked: (() => void) | undefined;
    const slot: Slot = { device, connected: false, stop: async (reason) => {
      // Aborting joinRelay closes the transport. Give the authenticated notice
      // a bounded delivery window before aborting or deleting the relay slot.
      // The daemon has already revoked access, so RPC checks reject throughout.
      if (reason === "revoked" && notifyRevoked) {
        notifyRevoked();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      controller.abort();
      close();
    } };
    this.slots.set(device.info.id, slot);
    const profile = this.profile(device);
    let failures = 0;
    const renew = setInterval(() => { void this.register(device).catch(() => {}); }, 10 * 60_000);
    void (async () => {
      try {
        while (!controller.signal.aborted) {
          try {
            await this.register(device);
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
            const raw = await waitForPhone(joinRelay(profile.relay, profile.deviceId, "host", device.host_token, undefined, signal, "devices"), signal);
            if (!raw) { failures = 0; continue; }
            close = () => { void raw.close(); };
            if (controller.signal.aborted) { close(); break; }
            const secured = await secureResume(raw, this.identity!, profile, "host", AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
            const channel = new JsonChannel(secured.connection, "host");
            notifyRevoked = () => { try { channel.send({ type: "revoked" }); } catch {} };
            let finish = () => {};
            const ended = new Promise<void>((resolve) => { finish = resolve; });
            let session: ReturnType<typeof createBridge>;
            const check = async (connection: DaemonConnection) => {
              const info = await connection.call("remote.check", { device_id: device.info.id }) as RemoteDeviceInfo;
              if (info.peer_id !== secured.remotePeer.toString()) throw new Error("Device identity changed");
            };
            let daemon: DaemonConnection | undefined;
            const started = performance.now();
            session = createBridge(channel, async () => {
              const connection = await (this.options.connect ?? connectPhone)();
              try { await check(connection); daemon = connection; return connection; }
              catch (error) { connection.close(); throw error; }
            }, (reason) => {
              slot.connected = false;
              if (!channel.closedByPhone) {
                if (this.endedSessions.length >= 100) this.endedSessions.shift();
                this.endedSessions.push({ reason, durationMs: Math.round(performance.now() - started) });
              }
              finish();
            }, {
              onGreeting: async () => { await session.approve(); slot.connected = true; failures = 0; },
              beforeCall: async () => { if (!daemon) throw new Error("Not authorized"); await check(daemon); },
              hostCall: async (method, config) => {
                if (!daemon) throw new Error("Not authorized");
                if (method === "mac.name") return { name: await macName() };
                if (method === "push.status") return daemon.call("remote.push_get", { device_id: device.info.id });
                if (!config || typeof config !== "object") throw new Error("Invalid notification configuration");
                return daemon.call("remote.push_set", { device_id: device.info.id, config });
              },
            });
            close = () => session.close();
            if (controller.signal.aborted) close();
            await ended;
          } catch { close(); }
          slot.connected = false;
          notifyRevoked = undefined;
          if (!controller.signal.aborted) await pause(Math.min(15_000, 1000 * 2 ** Math.min(failures++, 4)), controller.signal);
        }
      } finally { clearInterval(renew); close(); }
    })();
  }
}
