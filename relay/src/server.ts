import { Account, DAY, MINUTE, NO_LIMITS, Tally, type AccountLimits } from "./accounts";
import type { PushMessage } from "./fcm";
import { VoiceBudgetSpent } from "./mistral";
import type { MobileAccess, MobileRefusal } from "./mobile-access";
import { timingSafeEqual, createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";

const MAX_FRAME = 128 * 1024;
const MAX_BUFFER = 256 * 1024;
const ROOM_LIFETIME = 5 * 60_000;
const DEVICE_LEASE = 24 * 60 * 60_000;
const MANAGED_LEASE = 20 * 60_000;
/** Of one pairing at once: its phone and its Mac, and what a lost network leaves behind for a while. */
const PAIRING_CONNECTIONS = 10;
/** Of one end of a device in a minute. Past that, two that live share it, and would only throw each other out. */
const TAKEOVERS = 20;
/** What a message costs its account at least: the relay's work is by the message too. */
const SMALLEST_MESSAGE = 512;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAC_TAG = /^[A-Za-z0-9_-]{16}$/;
type Role = "host" | "phone";
type SocketData = { trace: string; openedAt: number; forwardedBytes: number; lastReceivedAt: number; roomId: string; room: Room; account?: Account; role?: Role; admittedAt?: number; pings?: boolean; timer?: ReturnType<typeof setTimeout> };
type Socket = ServerWebSocket<SocketData>;
type Room = {
  hostToken: string;
  phoneToken: string;
  expiresAt: number;
  host?: Socket;
  phone?: Socket;
  timer?: ReturnType<typeof setTimeout>;
  persistent?: boolean;
  /** Whose it is; none for the operator's. */
  account?: Account;
  connections: number;
  takeovers?: Tally;
  pushedAt?: number;
  voice?: { minute: Tally; inflight: boolean };
};

/** Why the relay refuses, the whole body of its answer: the Mac says it in a sentence. */
export type Refusal =
  | MobileRefusal
  | "sign_in_unchecked"
  | "too_many_devices" | "too_many_codes" | "too_many_connections" | "too_many_pushes" | "too_much_data"
  | "voice_busy" | "voice_day" | "voice_budget"
  | "relay_full";

function digest(value: string) { return createHash("sha256").update(value).digest(); }
/** Whether a secret shown is the one expected, compared in constant time. */
export function matches(value: string, expected: string) { return timingSafeEqual(digest(value), digest(expected)); }
function token(bytes = 32) { return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url"); }

export type RelayLog = {
  event: "connection_opened" | "role_authenticated" | "joined" | "connection_closed" | "forwarding_stopped" | "push_sent" | "push_failed";
  trace: string;
  role?: Role;
  code?: number;
  durationMs?: number;
  forwardedBytes?: number;
  /** How long each end had waited for the other. */
  hostWaitedMs?: number;
  phoneWaitedMs?: number;
  reason?: "invalid_frame" | "peer_unavailable" | "backpressure" | "send_failed" | "peer_timeout" | "taken_over" | "account_data" | "push_unregistered" | "push_delivery_failed";
};

export type RelayOptions = {
  adminToken: string;
  mobileAccess?: MobileAccess;
  requireGoogle?: boolean;
  hostname?: string;
  port?: number;
  /** Registered phones and pairing codes, all accounts together. */
  maxRooms?: number;
  maxConnections?: number;
  pushesPerMinute?: number;
  /** Each account's share; none by default. */
  accounts?: AccountLimits;
  roomLifetimeMs?: number;
  diagnostic?: (message: string) => void;
  telemetry?: (event: RelayLog) => void;
  peerTimeoutMs?: number;
  voice?: (signal: AbortSignal) => Promise<string>;
  /** Dictations in a day, all accounts together; not counted by default. */
  voicePerDay?: number;
  voiceTimeoutMs?: number;
  push?: (message: PushMessage) => Promise<"ok"|"unregistered">;
};

export function startRelay(options: RelayOptions) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(options.adminToken)) {
    throw new Error("RELAY_ADMIN_TOKEN must be a randomly generated token of at least 32 bytes");
  }
  const voiceTimeout = options.voiceTimeoutMs ?? 10_000;
  if (!Number.isInteger(voiceTimeout) || voiceTimeout < 1 || voiceTimeout > 10_000) throw new Error("Invalid voice timeout");
  const voicePending = new Set<AbortController>();
  const voiceMinute = new Tally(MINUTE);
  const voiceDay = new Tally(DAY);
  const voicePerDay = options.voicePerDay ?? Infinity;
  const rooms = new Map<string, Room>();
  const accounts = new Map<string, Account>();
  const limits = options.accounts ?? NO_LIMITS;
  const pushes = new Tally(MINUTE);
  const pushesPerMinute = options.pushesPerMinute ?? 120;
  const pending = new Set<Socket>();
  const all = new Set<Socket>();
  const maxRooms = options.maxRooms ?? 100;
  const maxConnections = options.maxConnections ?? 256;
  const nothing = () => ({ forwardedBytes: 0, pushes: 0, voiceSessions: 0, refused: {} as Partial<Record<Refusal, number>> });
  /** Since `usage` was last read. */
  let done = nothing();
  const roomLifetime = options.roomLifetimeMs ?? ROOM_LIFETIME;
  if (!Number.isInteger(roomLifetime) || roomLifetime < 1 || roomLifetime > ROOM_LIFETIME) {
    throw new Error("Room lifetime must not exceed five minutes");
  }

  // Track incoming application traffic only. Outbound data and native WS pings
  // can keep a dead mobile TCP connection alive for minutes after a handover.
  const peerTimeout = options.peerTimeoutMs ?? 10_000;
  if (!Number.isFinite(peerTimeout) || peerTimeout < 1) throw new Error("Invalid peer timeout");
  const watchdog = setInterval(() => {
    for (const room of rooms.values()) {
      if (!room.persistent) continue;
      const joined = room.host && room.phone;
      for (const socket of [room.host, room.phone]) {
        // Older ends say nothing while they wait.
        if (!socket || (!joined && !socket.data.pings)) continue;
        if (Date.now() - socket.data.lastReceivedAt > peerTimeout) {
          options.telemetry?.({ event: "forwarding_stopped", trace: socket.data.trace, role: socket.data.role, reason: "peer_timeout" });
          disconnectRoom(socket.data.roomId);
          break;
        }
      }
    }
  }, Math.min(1000, peerTimeout));
  watchdog.unref();
  /** Forgets the accounts that left, once what they used counts no more. */
  function sweep() { for (const [subject, account] of accounts) if (account.gone) accounts.delete(subject); }
  const sweeper = setInterval(sweep, MINUTE);
  sweeper.unref();

  function endRoom(id: string, reason = "session_ended") {
    const room = rooms.get(id);
    if (!room) return;
    options.diagnostic?.(`${reason} after ${Date.now() - (room.expiresAt - roomLifetime)}ms`);
    rooms.delete(id);
    room.account?.devices.delete(id);
    room.account?.codes.delete(id);
    clearTimeout(room.timer);
    room.host?.close(1000, "session ended");
    room.phone?.close(1000, "session ended");
  }

  function disconnectRoom(id: string) {
    const room = rooms.get(id);
    if (!room?.persistent) { endRoom(id); return; }
    const host = room.host; const phone = room.phone;
    room.host = undefined; room.phone = undefined;
    host?.close(1000, "session ended"); phone?.close(1000, "session ended");
  }

  /**
   * Gives an end's place to the connection that just proved to be it. The one before was left by a
   * network that changed or by an attempt given up, and what it had begun with the other end is over.
   */
  function takeOver(room: Room, role: Role, socket: Socket) {
    const before = room[role];
    room[role] = socket;
    if (!before) return;
    const other = role === "host" ? "phone" : "host";
    const peer = room[other];
    room[other] = undefined;
    options.telemetry?.({ event: "forwarding_stopped", trace: before.data.trace, role, reason: "taken_over" });
    before.close(1000, "taken over");
    peer?.close(1000, "session ended");
  }

  /** Whether an end may have this place: a pairing code is for the first that shows it. */
  function mayJoin(room: Room, role: Role) {
    if (!room[role]) return true;
    if (!room.persistent) return false;
    const takeovers = room.takeovers ??= new Tally(MINUTE);
    if (takeovers.used >= TAKEOVERS) return false;
    takeovers.add();
    return true;
  }

  function isAdmin(request: Request) {
    const auth = request.headers.get("authorization") ?? "";
    return auth.length <= 256 && matches(auth, `Bearer ${options.adminToken}`);
  }

  async function mobileGrant(request: Request) {
    const auth = request.headers.get("authorization") ?? "";
    if (!options.mobileAccess || auth.length > 4096 || !auth.startsWith("Bearer ")) return null;
    try { return await options.mobileAccess(auth.slice(7)); }
    catch { return "sign_in_unchecked"; }
  }

  async function hostGrant(request: Request) {
    return !options.requireGoogle && isAdmin(request)
      ? { subject: undefined, expiresAt: Infinity }
      : mobileGrant(request);
  }

  function accountOf(subject: string | undefined) {
    if (subject === undefined) return undefined;
    let account = accounts.get(subject);
    if (!account) accounts.set(subject, account = new Account(subject));
    return account;
  }

  const headers = { "Cache-Control": "no-store" };
  function refuse(status: number, code: Refusal, retryAfter?: number) {
    done.refused[code] = (done.refused[code] ?? 0) + 1;
    return new Response(code, { status, headers: retryAfter === undefined ? headers : { ...headers, "Retry-After": String(retryAfter) } });
  }
  function unauthorized(why: Refusal | null, status = 401) {
    if (why === null) return new Response("Unauthorized", { status, headers });
    return refuse(why === "sign_in_unchecked" ? 503 : status, why);
  }
  /** The count of what the account relayed that has reached its share. */
  function spent({ bytes }: Account) {
    return bytes.day.used >= limits.bytesPerDay ? bytes.day : bytes.hour.used >= limits.bytesPerHour ? bytes.hour : undefined;
  }
  /** Why the account may not connect one end more; undefined when it may. */
  function overShare(account: Account | undefined) {
    if (!account) return undefined;
    if (account.connections >= limits.connections) return refuse(429, "too_many_connections");
    const data = spent(account);
    return data && refuse(429, "too_much_data", data.startsAgainIn);
  }

  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 41240,
    maxRequestBodySize: 8192,
    // Bun's page for what `fetch` throws shows the source.
    development: false,
    error: () => new Response("Relay error", { status: 500, headers }),
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") return new Response("ok", { headers });
      if (url.pathname === "/v1/accounts" && request.method === "GET" && isAdmin(request)) {
        return Response.json([...accounts.values()].map((account) => account.usage()), { headers });
      }
      if (url.pathname === "/v1/mobile-access" && request.method === "POST") {
        if (!options.mobileAccess) return new Response("Mobile beta unavailable", { status: 404, headers });
        const grant = await mobileGrant(request);
        return grant === null || typeof grant === "string" ? unauthorized(grant, 403) : new Response(null, { status: 204, headers });
      }
      if (url.pathname === "/v1/rooms" && request.method === "POST") {
        const grant = await hostGrant(request);
        if (grant === null || typeof grant === "string") return unauthorized(grant);
        const account = accountOf(grant.subject);
        if (account && account.codes.size >= limits.codes) return refuse(429, "too_many_codes");
        const over = overShare(account);
        if (over) return over;
        if (rooms.size >= maxRooms) return refuse(503, "relay_full");
        const id = token(16);
        const hostToken = token();
        const phoneToken = token();
        const expiresAt = Math.min(Date.now() + roomLifetime, grant.expiresAt);
        const key = `rooms/${id}`;
        const timer = setTimeout(() => endRoom(key), expiresAt - Date.now());
        timer.unref();
        rooms.set(key, { hostToken, phoneToken, expiresAt, timer, account, connections: 0 });
        account?.codes.add(key);
        return Response.json({ room: id, hostToken, phoneToken, expiresAt }, { status: 201, headers });
      }
      if (url.pathname === "/v1/devices" && request.method === "POST") {
        const grant = await hostGrant(request);
        if (grant === null || typeof grant === "string") return unauthorized(grant);
        try {
          const registration = await request.json() as { deviceId?: unknown; hostToken?: unknown; phoneToken?: unknown };
          if (typeof registration.deviceId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(registration.deviceId) ||
              typeof registration.hostToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(registration.hostToken) ||
              typeof registration.phoneToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(registration.phoneToken)) throw new Error();
          const key = `devices/${registration.deviceId}`;
          const previous = rooms.get(key);
          const unchanged = previous && matches(previous.hostToken, registration.hostToken) && matches(previous.phoneToken, registration.phoneToken);
          if (previous && grant.subject !== previous.account?.subject &&
              !(grant.subject && !previous.account && unchanged)) {
            return new Response("Unauthorized", { status: 401, headers });
          }
          const account = accountOf(grant.subject);
          if (account && !account.devices.has(key) && account.devices.size >= limits.devices) return refuse(429, "too_many_devices");
          // Its Mac connects next, and could not read why the relay would refuse it there.
          const over = previous?.host ? undefined : overShare(account);
          if (over) return over;
          if (!previous && rooms.size >= maxRooms) return refuse(503, "relay_full");
          if (!unchanged && previous) endRoom(key);
          if (unchanged) clearTimeout(previous.timer);
          const expiresAt = Math.min(Date.now() + (grant.subject ? MANAGED_LEASE : DEVICE_LEASE), grant.expiresAt);
          const timer = setTimeout(() => endRoom(key), expiresAt - Date.now()); timer.unref();
          // Renewal retains the same authorization generation and its mint budget.
          if (unchanged) Object.assign(previous, { expiresAt, timer, account });
          else rooms.set(key, { hostToken: registration.hostToken, phoneToken: registration.phoneToken, expiresAt, timer, persistent: true, account, connections: 0 });
          account?.devices.add(key);
          return Response.json({ registered: true }, { headers });
        } catch { return new Response("Invalid registration", { status: 400, headers }); }
      }
      const voiceMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{22})\/voice-session$/.exec(url.pathname);
      if (voiceMatch && request.method === "POST") {
        if (url.search || request.body !== null) return new Response("Voice session takes no parameters", { status: 400, headers });
        const key = `devices/${voiceMatch[1]}`;
        const room = rooms.get(key);
        const auth = request.headers.get("authorization") ?? "";
        const authorized = () => room?.persistent && rooms.get(key) === room && room.expiresAt > Date.now() &&
          auth.length <= 256 && matches(auth, `Bearer ${room.phoneToken}`) &&
          !matches(auth, `Bearer ${room.hostToken}`) && !matches(auth, `Bearer ${options.adminToken}`);
        if (!room || !authorized()) return new Response("Unauthorized", { status: 401, headers });
        const host = room.host;
        const phone = room.phone;
        const connected = () => host && phone && room.host === host && room.phone === phone &&
          host.readyState === 1 && phone.readyState === 1 &&
          Date.now() - host.data.lastReceivedAt <= peerTimeout && Date.now() - phone.data.lastReceivedAt <= peerTimeout;
        if (!connected()) return new Response("Connect the phone and Mac before dictating", { status: 409, headers });
        if (!options.voice) return new Response("Voice unavailable", { status: 503, headers });
        const { account } = room;
        const budget = room.voice ??= { minute: new Tally(MINUTE), inflight: false };
        // Everyone's minute counts the tokens given: requests the provider refuses keep nobody else waiting.
        if (budget.inflight || budget.minute.used >= 6 || voiceMinute.used + voicePending.size >= 60 || voicePending.size >= 4 ||
            (account && account.voice.minute.used >= limits.voicePerMinute)) return refuse(429, "voice_busy", 60);
        if (account && account.voice.day.used >= limits.voicePerDay) return refuse(429, "voice_day", account.voice.day.startsAgainIn);
        if (voiceDay.used >= voicePerDay) return refuse(503, "voice_budget", voiceDay.startsAgainIn);
        budget.minute.add(); account?.voice.minute.add(); budget.inflight = true;
        const controller = new AbortController();
        voicePending.add(controller);
        const timeout = setTimeout(() => controller.abort(), voiceTimeout);
        try {
          // The race also bounds injected providers that do not implement AbortSignal.
          const cancelled = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Voice timeout")), { once: true }));
          const token = await Promise.race([options.voice(controller.signal), cancelled]);
          if (!authorized()) return new Response("Unauthorized", { status: 401, headers });
          if (!connected()) return new Response("Reconnect the phone and Mac before dictating", { status: 409, headers });
          voiceMinute.add(); voiceDay.add(); account?.voice.day.add(); done.voiceSessions++;
          return new Response(token, { headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
        } catch (error) {
          if (error instanceof VoiceBudgetSpent) return refuse(503, "voice_budget");
          return new Response("Voice provider unavailable", { status: controller.signal.aborted ? 504 : 502, headers });
        } finally {
          clearTimeout(timeout);
          voicePending.delete(controller);
          budget.inflight = false;
        }
      }
      const pushMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{22})\/push$/.exec(url.pathname);
      if (pushMatch && request.method === "POST" && !url.search) {
        const room = rooms.get(`devices/${pushMatch[1]}`);
        const credential = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (!room?.persistent || room.expiresAt <= Date.now() || !matches(credential, room.hostToken)) return new Response("Unauthorized", {status:401,headers});
        if (!options.push) return new Response("Push unavailable", {status:503,headers});
        try {
          const value=await request.json() as PushMessage;
          if((value.provider !== undefined && !["fcm", "apns"].includes(value.provider)) || (value.provider === "apns" && !/^(?:[a-fA-F0-9]{2}){8,2048}$/.test(value.token)) || typeof value.token!=="string" || !/^[A-Za-z0-9_:-]{16,4096}$/.test(value.token) || !["approval","completed","error","idle","session","review"].includes(value.kind) || !["fr","en"].includes(value.language) || (value.workspace!==undefined && (typeof value.workspace!=="string" || value.workspace.length>80 || /[\u0000-\u001f\u007f]/.test(value.workspace))) || [value.workspace_id,value.chat_id].some(id=>id!==undefined && (typeof id!=="string" || !UUID.test(id))) || (value.mac!==undefined && (typeof value.mac!=="string" || !MAC_TAG.test(value.mac))) || (value.mac_name!==undefined && (typeof value.mac_name!=="string" || !value.mac_name || [...value.mac_name].length>40 || /[\u0000-\u001f\u007f]/.test(value.mac_name)))) return new Response("Invalid push",{status:400,headers});
          // Checked once the body is read, and counted at once: requests that wait on theirs do not pass together.
          const { account } = room;
          const now=Date.now();
          if(pushes.used>=pushesPerMinute || now-(room.pushedAt??0)<1000)return new Response("Try later",{status:429,headers});
          if(account && account.pushes.day.used>=limits.pushesPerDay)return refuse(429,"too_many_pushes",account.pushes.day.startsAgainIn);
          if(account && account.pushes.minute.used>=limits.pushesPerMinute)return refuse(429,"too_many_pushes",account.pushes.minute.startsAgainIn);
          // Only allowlisted fields leave the relay. Never forward arbitrary request payloads.
          room.pushedAt=now;pushes.add();account?.pushes.minute.add();account?.pushes.day.add();done.pushes++;
          const result=await options.push({provider:value.provider ?? "fcm",token:value.token,kind:value.kind,language:value.language,workspace:value.workspace,workspace_id:value.workspace_id,chat_id:value.chat_id,mac:value.mac,mac_name:value.mac_name});
          options.telemetry?.({event:result==="unregistered"?"push_failed":"push_sent",trace:crypto.randomUUID(),...(result==="unregistered"?{reason:"push_unregistered" as const}:{})});
          return new Response("ok",{status:result==="unregistered"?410:200,headers});
        } catch { options.telemetry?.({event:"push_failed",trace:crypto.randomUUID(),reason:"push_delivery_failed"}); return new Response("Push unavailable",{status:503,headers}); }
      }
      const match = /^\/v1\/(rooms|devices)\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
      const key = match ? `${match[1]}/${match[2]}` : "";
      if (request.method === "DELETE" && match?.[1] === "devices") {
        if (!isAdmin(request)) {
          const grant = await mobileGrant(request);
          if (grant === null || typeof grant === "string") return unauthorized(grant);
          const room = rooms.get(key);
          if (room && room.account?.subject !== grant.subject) return unauthorized(null);
        }
        endRoom(key); return new Response("ok", { headers });
      }
      if (request.method === "GET" && match && !url.search) {
        const room = rooms.get(key);
        if (!room) return new Response("Unavailable", { status: 404, headers });
        if (room.connections >= PAIRING_CONNECTIONS) return refuse(429, "too_many_connections");
        const over = overShare(room.account);
        if (over) return over;
        if (all.size >= maxConnections) return refuse(503, "relay_full");
        if (server.upgrade(request, { data: { roomId: key, room, account: room.account, trace: crypto.randomUUID(), openedAt: Date.now(), lastReceivedAt: Date.now(), forwardedBytes: 0 } })) return;
      }
      return new Response("Not found", { status: 404, headers });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME,
      idleTimeout: 30,
      perMessageDeflate: false,
      backpressureLimit: MAX_BUFFER,
      closeOnBackpressureLimit: true,
      open(socket) {
        options.telemetry?.({ event: "connection_opened", trace: socket.data.trace });
        // Bun calls this within `upgrade`: the next request already counts it.
        all.add(socket);
        socket.data.room.connections++;
        if (socket.data.account) socket.data.account.connections++;
        pending.add(socket);
        socket.data.timer = setTimeout(() => socket.close(1008, "authentication required"), 5000);
        socket.data.timer.unref();
      },
      message(socket, data) {
        socket.data.lastReceivedAt = Date.now();
        const room = rooms.get(socket.data.roomId);
        if (!room || room.expiresAt <= Date.now()) { socket.close(1008, "session expired"); return; }
        if (!socket.data.role) {
          try {
            if (typeof data !== "string" || data.length > 256) throw new Error();
            const auth = JSON.parse(data) as { role?: unknown; token?: unknown };
            const role = auth.role;
            if ((role !== "host" && role !== "phone") || typeof auth.token !== "string" ||
                !matches(auth.token, role === "host" ? room.hostToken : room.phoneToken) || !mayJoin(room, role)) {
              throw new Error();
            }
            const now = Date.now();
            socket.data.role = role;
            socket.data.admittedAt = now;
            options.telemetry?.({ event: "role_authenticated", trace: socket.data.trace, role });
            takeOver(room, role, socket);
            clearTimeout(socket.data.timer);
            pending.delete(socket);
            if (room.host && room.phone) {
              room.host.data.lastReceivedAt = now;
              room.phone.data.lastReceivedAt = now;
              options.telemetry?.({ event: "joined", trace: room.phone.data.trace,
                hostWaitedMs: now - (room.host.data.admittedAt ?? now), phoneWaitedMs: now - (room.phone.data.admittedAt ?? now) });
              room.host.send('{"type":"ready"}');
              room.phone.send('{"type":"ready"}');
            }
          } catch { socket.close(1008, "authentication failed"); }
          return;
        }
        const { account } = socket.data;
        if (account) {
          const cost = Math.max(typeof data === "string" ? data.length : data.byteLength, SMALLEST_MESSAGE);
          account.bytes.hour.add(cost); account.bytes.day.add(cost);
          if (spent(account)) {
            options.telemetry?.({ event: "forwarding_stopped", trace: socket.data.trace, role: socket.data.role, reason: "account_data" });
            for (const id of [...account.devices, ...account.codes]) disconnectRoom(id);
            return;
          }
        }
        if (data === '{"type":"ping"}') { socket.data.pings = true; socket.send('{"type":"pong"}'); return; }
        // From here on the relay accepts only opaque binary data. It does not
        // parse Noise or agent messages, persist payloads or log request URLs.
        const other = socket.data.role === "host" ? room.phone : room.host;
        if (typeof data === "string" || data.byteLength === 0 || !other || other.getBufferedAmount() > MAX_BUFFER) {
          const reason = typeof data === "string" || data.byteLength === 0 ? "invalid_frame" : !other ? "peer_unavailable" : "backpressure";
          options.telemetry?.({ event: "forwarding_stopped", trace: socket.data.trace, role: socket.data.role, reason });
          disconnectRoom(socket.data.roomId);
          return;
        }
        options.diagnostic?.(`forward ${socket.data.role} ${data.byteLength} bytes`);
        if (other.sendBinary(data) === 0) {
          options.telemetry?.({ event: "forwarding_stopped", trace: socket.data.trace, role: socket.data.role, reason: "send_failed" });
          disconnectRoom(socket.data.roomId);
        } else { socket.data.forwardedBytes += data.byteLength; done.forwardedBytes += data.byteLength; }
      },
      close(socket, code) {
        options.telemetry?.({ event: "connection_closed", trace: socket.data.trace, role: socket.data.role,
          code, durationMs: Date.now() - socket.data.openedAt, forwardedBytes: socket.data.forwardedBytes });
        options.diagnostic?.(`close ${socket.data.role ?? "unauthenticated"} code ${code}`);
        all.delete(socket);
        socket.data.room.connections--;
        if (socket.data.account) socket.data.account.connections--;
        pending.delete(socket);
        clearTimeout(socket.data.timer);
        if (socket.data.role && rooms.get(socket.data.roomId)?.[socket.data.role] === socket) disconnectRoom(socket.data.roomId);
      },
    },
  });

  return {
    server,
    sweep,
    /** For the log, by no account: what the relay holds now, and what it did since this was last read. */
    usage() {
      const since = done;
      done = nothing();
      const codes = [...rooms.values()].filter((room) => !room.persistent).length;
      return { accounts: accounts.size, devices: rooms.size - codes, codes, connections: all.size, ...since, voiceSessionsToday: voiceDay.used };
    },
    stop() {
      clearInterval(watchdog);
      clearInterval(sweeper);
      for (const controller of voicePending) controller.abort();
      for (const id of rooms.keys()) endRoom(id);
      for (const socket of pending) { clearTimeout(socket.data.timer); socket.close(); }
      server.stop(true);
    },
  };
}
