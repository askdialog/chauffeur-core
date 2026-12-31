import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import type { InterruptParams, RetryParams } from "@chauffeur/protocol";
import { generateIdentity, peerIdFromPrivateKey, randomToken, joinRelay, securePairing, JsonChannel, HISTORY_PAGE_TOO_LARGE } from "@chauffeur/remote";
import { startRelay } from "../src/server";
import { allowedRequest, createBridge, phoneCanvas, REPLY_TOO_LARGE, REVIEW_TOO_LARGE } from "../src/bridge";
import { connectDaemon, openPreview } from "../src/daemon";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(adaptiveHistory = false, largeReview = false) {
  const folder = await mkdtemp(join(tmpdir(), "chauffeur-mobile-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  const socket = join(folder, "daemon.sock");
  const server = createServer();
  // The daemon's `/preview` route: refused for a preview not declared, else its bytes echoed.
  const sockets = new WebSocketServer({ server, verifyClient: (info, done) => info.req.url === "/preview/denied/0" ? done(false, 404, "no such preview declared there") : done(true) });
  cleanup.push(() => { for (const client of sockets.clients) client.terminate(); sockets.close(); server.close(); });
  const calls: string[] = []; const received: { method: string; params: unknown }[] = [];
  sockets.on("connection", (ws, upgrade) => upgrade.url?.startsWith("/preview/") ? ws.on("message", (data: Buffer) => {
    if (data.length) ws.send(Buffer.concat([Buffer.from(`echo ${upgrade.url}:`), data])); else ws.close();
  }) : ws.on("message", (data) => {
    const request = JSON.parse(data.toString()); calls.push(request.method); received.push({ method: request.method, params: request.params });
    const results: Record<string, unknown> = { hello: { protocol_version: 1 }, "workspace.list": { workspaces: [{ id: "w", title: "Private workspace" }] }, "events.history": { events: [{ seq: 1, text: "🛠️".repeat(adaptiveHistory && request.params.limit > 25 ? 90_000 : 30_000) }] }, "events.subscribe": { subscription: "s", last_seq: 1 }, "chat.send": { id: "c" },
      "repos.cached": { repos: [{ name: "web", key: "web", full_name: "acme/web", clone_path: "/Users/me/src/web", is_default: true }, { name: "api", key: "api", full_name: "acme/api", clone_path: null, is_default: false }] },
      "workspace.create": { workspace: { id: "n", state: "creating" }, chat: null },
      "chat.list": { chats: [{ id: "c", title: "x".repeat(3000) }] },
      "board.get": { note: { text: "z".repeat(1_100_000), version: 1 }, steps: [] },
      "reviews.info": { subjects: [{ id: "s", title: largeReview ? "x".repeat(1_000_000) : "Subject" }], moved: [], projection: null, reports: [], followups: [] } };
    const event = (subscription: string, event: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { subscription, envelope: { seq: null, event } } }));
    if (request.params.light) {
      const envelope = { seq: 200, event: { scope: "chat", chat_id: "c", workspace_id: "w",
        event: { type: "tool_result", tool_use_id: "a", output: "x".repeat(600000), is_error: false } } };
      if (request.method === "events.history") results[request.method] = { tail: true, events: [envelope] };
      if (request.method === "events.subscribe") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { subscription: "s", envelope } }));
      }
    }
    if (request.method === "events.subscribe" && request.params.workspaces.length) {
      event("t", { scope: "workspace", workspace_id: "w", event: { type: "terminal_output", terminal_id: "x", data: "secret" } });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { subscription: "t", last_seq: 1 } }));
      setTimeout(() => {
        event("t", { scope: "chat", workspace_id: "w", chat_id: "other", event: { type: "text_delta", message_id: "b", text: "Other chat" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_output", process_id: "p", line: "secret" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "transfer", transfer: { id: "tr", phase: "running", log: ["Stopping on this Mac"] } } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_started", process_id: "run", kind: "run", repo: "web", name: "dev", command: "bun dev" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_output", process_id: "run", stream: "stdout", line: "secret" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "progress", message: "Fetching web" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_started", process_id: "setup", kind: "setup", repo: "web", name: "setup", command: "bun install" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_output", process_id: "setup", stream: "stdout", line: "Resolving dependencies" } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "process_exited", process_id: "setup", exit_code: 0 } });
        event("t", { scope: "workspace", workspace_id: "w", event: { type: "state_changed", state: "ready", error: null } });
      }, 20);
      return;
    }
    if (request.method === "events.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { subscription: "s", envelope: { seq: null, event: { scope: "chat", chat_id: "c", event: { type: "text_delta", message_id: "a", text: "Live reply" } } } } }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method] ?? {} }));
  }));
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const stopped: string[] = [];
  const adminToken = randomToken();
  const relay = startRelay({ adminToken, port: 0, telemetry: event => {
    if (event.event === "forwarding_stopped") stopped.push(event.reason ?? "unknown");
  } }); cleanup.push(() => relay.stop());
  const origin = `ws://127.0.0.1:${relay.server.port}`;
  const response = await fetch(`http://127.0.0.1:${relay.server.port}/v1/rooms`, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
  const room = await response.json() as { room: string; hostToken: string; phoneToken: string; expiresAt: number };
  const hostKey = await generateIdentity("Ed25519"); const phoneKey = await generateIdentity("Ed25519");
  const invitation = { version: 1 as const, relay: origin, room: room.room, phoneToken: room.phoneToken, hostPeerId: peerIdFromPrivateKey(hostKey).toString(), pairingKey: randomToken(), expiresAt: room.expiresAt };
  const [h, p] = await Promise.all([joinRelay(origin, room.room, "host", room.hostToken), joinRelay(origin, room.room, "phone", room.phoneToken)]);
  const [host, phone] = await Promise.all([securePairing(h, hostKey, invitation, "host"), securePairing(p, phoneKey, invitation, "phone")]);
  const hostChannel = new JsonChannel(host.connection, "host"); const phoneChannel = new JsonChannel(phone.connection);
  cleanup.push(() => { hostChannel.close(); phoneChannel.close(); });
  const bridge = createBridge(hostChannel, () => connectDaemon(socket), undefined, { openPreview: (workspace, offset, handle) => openPreview(socket, workspace, offset, handle) });
  const messages: any[] = []; phoneChannel.onmessage = (message) => messages.push(message);
  async function waitFor(predicate: (message: any) => boolean) {
    for (let i = 0; i < 200; i++) { const found = messages.find(predicate); if (found) return found; await Bun.sleep(5); }
    throw new Error("Expected session message did not arrive");
  }
  let id = 0;
  async function request(method: string, params: unknown) { const current = ++id; phoneChannel.send({ type: "rpc", id: current, method, params }); return waitFor((message) => message.type === "result" && message.id === current); }
  return { calls, received, bridge, request, waitFor, phoneChannel, messages, phoneStream: p, stopped };
}
test("a slow phone reads eight histories in order without overflowing the relay", async () => {
  const { bridge, waitFor, phoneChannel, phoneStream, messages, stopped } = await fixture();
  await bridge.approve();
  await waitFor(message => message.type === "authorized");
  const receive = phoneStream.receive.bind(phoneStream);
  const unread: ArrayBuffer[] = [];
  let peak = 0;
  phoneStream.receive = data => {
    if (!(data instanceof ArrayBuffer)) throw new Error("Expected binary data");
    unread.push(data);
    peak = Math.max(peak, unread.reduce((sum, packet) => sum + packet.byteLength, 0));
  };
  const timer = setInterval(() => {
    const packet = unread.shift();
    if (packet) receive(packet);
  }, 25);
  try {
    const ids = Array.from({ length: 8 }, (_, index) => index + 1);
    for (const id of ids) phoneChannel.send({ type: "rpc", id, method: "events.history", params: { chat: "c", limit: 25 } });
    for (let i = 0; i < 800 && messages.length < 9 && !stopped.length; i++) await Bun.sleep(10);
    expect(stopped).toEqual([]);
    expect(phoneStream.status).toBe("open");
    // Include the Noise headers and tags around the 128 KiB window.
    expect(peak).toBeLessThan(132 * 1024);
    expect(messages.slice(1).map(message => message.id)).toEqual(ids);
    for (const message of messages.slice(1)) expect(message.result.events[0].text).toBe("🛠️".repeat(30_000));
  } finally { clearInterval(timer); }
}, 12_000);

test("requires approval then reads history and streams over Noise through the Unix endpoint", async () => {
  const f = await fixture();
  f.phoneChannel.send({ type: "check" });
  expect((await f.waitFor((message) => message.type === "approval_required")).type).toBe("approval_required");
  expect((await f.request("workspace.list", {})).error).toContain("Approve"); expect(f.calls).toEqual([]);
  await f.bridge.approve(); await f.waitFor((m) => m.type === "authorized");
  expect((await f.request("workspace.list", { include_archived: false })).result.workspaces[0].title).toBe("Private workspace");
  expect((await f.request("events.history", { chat: "c", limit: 25 })).result.events[0].text).toBe("🛠️".repeat(30_000));
  await f.request("events.subscribe", { all: false, registry: false, workspaces: [], chats: ["c"], ephemeral: true, after_seq: 1 });
  expect((await f.waitFor((m) => m.type === "event")).event.params.envelope.event.event.text).toBe("Live reply");
  for (const method of ["chat.send", "chat.interrupt", "chat.respond"]) expect((await f.request(method, { chat: "c", text: "Hello", request_id: "r", response: { type: "allow", always: false } })).error).toBeUndefined();
  expect(f.calls).toContain("chat.send");
  let closed = false; f.phoneChannel.onclose = () => { closed = true; }; f.bridge.close();
  for (let i = 0; i < 100 && !closed; i++) await Bun.sleep(5);
  expect(closed).toBe(true);
}, 10_000);
test("refuses privileged methods and broad history or subscriptions after approval", async () => {
  const f = await fixture(); await f.bridge.approve();
  for (const [method, params] of [["daemon.shutdown", {}], ["files.write", {}], ["terminal.open", {}], ["chat.shell", { chat: "c", command: "id" }], ["settings.get", {}], ["mobile.status", {}], ["mobile.configure", { enabled: true, relay: "wss://relay.example", operator_token: "a".repeat(64) }], ["events.history", { limit: 25 }], ["events.history", { chat: "c", limit: 1000 }], ["events.subscribe", { all: true, chats: [], workspaces: [] }], ["chat.send", { chat: "c", text: "x", images: ["secret"] }]] as const) expect((await f.request(method, params)).error).toBe("Method not available from mobile");
  expect(f.calls).toEqual(["hello"]);
});


test("the phone's Send now reaches the daemon as one, not as a plain interruption", async () => {
  const f = await fixture(); await f.bridge.approve();
  const params: InterruptParams = { chat: "c", send_now: true };
  expect((await f.request("chat.interrupt", params)).error).toBeUndefined();
  expect(f.received.at(-1)).toEqual({ method: "chat.interrupt", params });
});

test("the phone can have the agent given what it did not get, one it may have read included", async () => {
  const f = await fixture(); await f.bridge.approve();
  for (const params of [{ chat: "c" }, { chat: "c", message_id: "m1" }] satisfies RetryParams[]) {
    expect((await f.request("chat.retry", params)).error).toBeUndefined();
    expect(f.received.at(-1)).toEqual({ method: "chat.retry", params });
  }
});

test("oversized history pages return a retryable error without closing the encrypted session", async () => {
  const f = await fixture(true); await f.bridge.approve();
  expect((await f.request("events.history", { chat: "c", limit: 200 })).error).toBe(HISTORY_PAGE_TOO_LARGE);
  expect((await f.request("events.history", { chat: "c", limit: 25 })).result.events[0].text).toBe("🛠️".repeat(30_000));
  expect((await f.request("workspace.list", { include_archived: false })).result.workspaces).toHaveLength(1);
});

test("a transfer is started or cancelled between this Mac and a declared machine by name, and its workspace sends no terminal, script or other chat output", async () => {
  const f = await fixture(); await f.bridge.approve();
  const here = { kind: "here" }, vm = { kind: "machine", name: "vm" };
  for (const [method, params] of [
    ["cloud.transfer.machines", {}],
    ["cloud.transfer.status", { workspace: "w" }],
    ["cloud.transfer.start", { workspace: "w", source: here, destination: vm, keep_local_copy: false }],
    ["cloud.transfer.start", { workspace: "w", source: vm, destination: here, keep_local_copy: true }],
    ["cloud.transfer.cancel", { workspace: "w", source: here, destination: vm, keep_local_copy: false }],
    ["cloud.transfer.start", { workspace: "w", source: here, destination: vm, interrupt: true }],
    ["cloud.transfer.interrupt", { workspace: "w" }],
  ] as const) expect((await f.request(method, params)).error).toBeUndefined();
  expect(f.calls.filter((method) => method.startsWith("cloud.transfer."))).toEqual(["cloud.transfer.machines", "cloud.transfer.status", "cloud.transfer.start", "cloud.transfer.start", "cloud.transfer.cancel", "cloud.transfer.start", "cloud.transfer.interrupt"]);
  for (const params of [
    { workspace: "w", source: here, destination: { kind: "socket", path: "/tmp/vm.sock" } },
    { workspace: "w", source: { kind: "socket", path: "/tmp/mac.sock" }, destination: vm },
    { workspace: "w", source: here, destination: vm, controller: "/tmp/controller.sock" },
    { workspace: "w", source: vm, destination: { kind: "machine", name: "gcp" } },
    { workspace: "w", source: here, destination: here },
    { workspace: "w", source: here, destination: { ...vm, path: "/tmp/vm.sock" } },
    { workspace: "w", source: here, destination: vm, keep_local_copy: "yes" },
    { workspace: "w", source: here, destination: vm, interrupt: "now" },
  ]) for (const method of ["cloud.transfer.start", "cloud.transfer.cancel"]) expect((await f.request(method, params)).error).toBe("Method not available from mobile");
  for (const params of [{}, { workspace: 1 }, { workspace: "w", source: here }])
    expect((await f.request("cloud.transfer.interrupt", params)).error).toBe("Method not available from mobile");
  for (const params of [
    { all: false, chats: [], workspaces: ["w"], ephemeral: true, after_seq: 0 },
    { all: false, chats: [], workspaces: ["w", "v"], ephemeral: true },
    { all: false, chats: ["c"], workspaces: ["w"], ephemeral: true },
    { all: false, registry: true, chats: [], workspaces: ["w"], ephemeral: true },
    { all: false, office: true, chats: [], workspaces: ["w"], ephemeral: true },
  ]) expect((await f.request("events.subscribe", params)).error).toBe("Method not available from mobile");
  expect((await f.request("events.subscribe", { all: false, registry: false, chats: [], workspaces: ["w"], ephemeral: true })).result.subscription).toBe("t");
  expect((await f.waitFor((m) => m.type === "event")).event.params.envelope.event.event.type).toBe("transfer");
  await Bun.sleep(30);
  expect(JSON.stringify(f.messages.filter((m) => m.type === "event"))).not.toMatch(/secret|Other chat/);
});
test("a preview's connection passes through the host to the daemon's preview route once approved", async () => {
  const f = await fixture();
  f.phoneChannel.send({ type: "tunnel_open", tunnel: 1, workspace: "shop", offset: 2 });
  expect((await f.waitFor((m) => m.type === "tunnel_close" && m.tunnel === 1)).error).toContain("Approve");
  await f.bridge.approve();
  expect((await f.request("previews.list", { workspace: "shop" })).error).toBeUndefined();
  expect((await f.request("previews.list", { workspace: "shop", socket: "/elsewhere.sock" })).error).toBe("Method not available from mobile");
  f.phoneChannel.send({ type: "tunnel_open", tunnel: 2, workspace: "shop", offset: 2 });
  f.phoneChannel.send({ type: "tunnel_data", tunnel: 2, data: Buffer.from("GET /").toString("base64") });
  const answer = await f.waitFor((m) => m.type === "tunnel_data" && m.tunnel === 2);
  expect(Buffer.from(answer.data, "base64").toString()).toBe("echo /preview/shop/2:GET /");
  expect((await f.waitFor((m) => m.type === "tunnel_ack" && m.tunnel === 2)).bytes).toBe(5);
  f.phoneChannel.send({ type: "tunnel_end", tunnel: 2 });
  await f.waitFor((m) => m.type === "tunnel_close" && m.tunnel === 2);
  f.phoneChannel.send({ type: "tunnel_open", tunnel: 3, workspace: "denied", offset: 0 });
  expect((await f.waitFor((m) => m.type === "tunnel_close" && m.tunnel === 3)).error).toContain("no such preview declared there");
  f.phoneChannel.send({ type: "tunnel_open", tunnel: 4, workspace: "../etc", offset: 0 });
  expect((await f.waitFor((m) => m.type === "tunnel_close" && m.tunnel === 4)).error).toBe("Invalid preview");
});


test("mobile can mark only the named workspace seen after approval", async () => {
  const f = await fixture();
  expect((await f.request("workspace.seen", { workspace: "w" })).error).toContain("Approve");
  await f.bridge.approve();
  expect((await f.request("workspace.seen", { workspace: "w" })).error).toBeUndefined();
  expect(f.calls).toContain("workspace.seen");
  for (const params of [{}, { workspace: 1 }, { workspace: "w", unread: true }])
    expect((await f.request("workspace.seen", params)).error).toBe("Method not available from mobile");
});


test("confirmed sends have the same mobile limits as ordinary text sends", () => {
  expect(allowedRequest("chat.send_confirmed", { chat: "c", text: "hello", client_id: "send" })).toBe(true);
  expect(allowedRequest("chat.send_confirmed", { chat: "c", text: "x".repeat(16001), client_id: "send" })).toBe(false);
  expect(allowedRequest("chat.send_confirmed", { chat: "c", text: "hello", images: [{}] })).toBe(false);
});

test("an approved phone can list workspace models and change one without gaining permission-setting access", async () => {
  const f = await fixture();
  expect((await f.request("models.list", { refresh: false, workspace: "w" })).error).toBe("Approve access on your Mac first");
  await f.bridge.approve();
  for (const [method, params] of [
    ["models.list", { refresh: false, workspace: "w" }],
    ["chat.configure", { chat: "c", model: "opus", effort: "high", fast: false }],
    ["chat.configure", { chat: "c", model: "gpt-6.1-sol", agent: "codex", confirm_agent: "claude" }],
    ["chat.configure", { chat: "c", model: "opus", effort: "high", fast: false, ultracode: true }],
    ["chat.configure", { chat: "c", model: "devstral", agent: "vibe", confirm_agent: "codex" }],
  ] as const) expect((await f.request(method, params)).error).toBeUndefined();
  const count = f.calls.length;
  for (const params of [
    { chat: "c", model: "opus", permission_mode: "bypass_permissions" },
    { chat: "c", permission_mode: "plan" },
    { chat: "c", model: "opus", agent: "unknown" },
    { chat: "c", model: "opus", fast: "yes" },
    { chat: "c", model: "opus", ultracode: "yes" },
    { chat: "c", ultracode: true },
    { chat: "c", model: "opus", effort: {} },
    { chat: "c", model: "" },
  ]) expect((await f.request("chat.configure", params)).error).toBe("Method not available from mobile");
  expect((await f.request("models.list", { refresh: false, socket: "/tmp/other.sock" })).error).toBe("Method not available from mobile");
  expect(f.calls).toHaveLength(count);
});

test("mobile Canvas reads stay scoped to a chat and bounded offsets without filesystem access", () => {
  expect(allowedRequest("design.canvas", { chat: "c" })).toBe(true);
  expect(allowedRequest("design.resource", { chat: "c", file: "a.html", offset: 0, version: null })).toBe(true);
  for (const params of [{ chat: "c", file: "x", offset: -1, version: null }, { chat: "c", file: "x", offset: 17 * 1024 * 1024, version: null }, { chat: "c", file: "x", offset: 0, version: null, root: "/" }]) expect(allowedRequest("design.resource", params)).toBe(false);
  expect(allowedRequest("design.canvas", { chat: "c", root: "/" })).toBe(false);
  expect(allowedRequest("files.read", { workspace: "w", path: "/etc/hosts" })).toBe(false);
  expect(allowedRequest("design.share_start", { chat: "c" })).toBe(false);
});


test("phone Canvas manifests carry availability without the Mac filesystem capability", () => {
  const screen = { file: "a.html", width: 390, height: 844, url: "http://127.0.0.1:9/daemon-secret/w/c/a.html" };
  const result = phoneCanvas({ chat: "c", dir: "/design", pages: [{ name: "Page", sections: [{ title: "Section", screens: [screen] }] }], unsorted: [screen] });
  expect(result.unsorted[0].url).toBe("canvas:available");
  expect(JSON.stringify(result)).not.toContain("daemon-secret");
  expect(JSON.stringify(result)).not.toContain("127.0.0.1");
  expect(screen.url).toContain("daemon-secret");
});

test("a phone creates a workspace in the background from repos cloned on this Mac, and follows its setup but no other script", async () => {
  const f = await fixture(); await f.bridge.approve();
  const repos = (await f.request("repos.cached", { refresh: false })).result.repos;
  expect(repos).toEqual([{ name: "web", key: "web", full_name: "acme/web", clone_path: null, is_default: true }]);
  const create = { repos: ["web"], tickets: ["DIA-1"], prompt: "Fix the export", agent: "claude", model: "opus", effort: "high", fast: false, background: true };
  expect((await f.request("workspace.create", create)).result.workspace.id).toBe("n");
  expect((await f.request("workspace.create", { ...create, repos: ["api"] })).error).toBe("Not cloned on this Mac: api");
  expect(f.calls.filter(method => method === "workspace.create")).toHaveLength(1);
  for (const more of [{ ultracode: true }, { agent: "vibe", model: "devstral" }]) expect((await f.request("workspace.create", { ...create, ...more })).error).toBeUndefined();
  for (const params of [
    { ...create, background: false }, { ...create, repos: [] }, { ...create, prompt: " " }, { ...create, prompt: "x".repeat(16_001) },
    { ...create, parent: "w" }, { ...create, workspace_share: "s" }, { ...create, explore: true }, { ...create, design: {} },
    { ...create, permission_mode: "bypass_permissions" }, { ...create, images: [] }, { ...create, no_repos: true }, { ...create, agent: "other" }, { ...create, ultracode: 1 },
  ]) expect((await f.request("workspace.create", params)).error).toBe("Method not available from mobile");
  expect((await f.request("repos.cached", { refresh: true })).error).toBe("Method not available from mobile");
  expect((await f.request("linear.search", { query: "export", limit: 20 })).error).toBeUndefined();
  for (const params of [{ query: "x", milestones: true }, { query: "x", limit: 500 }, { query: 1 }])
    expect((await f.request("linear.search", params)).error).toBe("Method not available from mobile");
  await f.request("events.subscribe", { all: false, registry: false, chats: [], workspaces: ["w"], ephemeral: true });
  await f.waitFor((m) => m.type === "event" && m.event.params.envelope.event.event.type === "state_changed");
  const types = f.messages.filter((m) => m.type === "event").map((m) => m.event.params.envelope.event.event.type);
  expect(types).toEqual(["transfer", "progress", "process_started", "process_output", "process_exited", "state_changed"]);
  expect(JSON.stringify(f.messages.filter((m) => m.type === "event"))).not.toMatch(/secret/);
});

test("the phone logs in to a declared session through its remote login only", () => {
  expect(allowedRequest("session.login", { workspace: "w", name: "aws-sso", remote: true })).toBe(true);
  expect(allowedRequest("session.login", { workspace: "w", name: "aws-sso", remote: false })).toBe(false);
  expect(allowedRequest("session.login", { workspace: "w", name: "aws-sso" })).toBe(false);
  expect(allowedRequest("session.login", { workspace: "w", name: "aws-sso", remote: true, command: "sh" })).toBe(false);
});

test("the phone runs a failed setup again, or marks it as seen, and never another command", () => {
  expect(allowedRequest("process.setup", { workspace: "w", process: "p" })).toBe(true);
  for (const params of [{ workspace: "w" }, { workspace: "w", process: "p", command: "sh" }]) expect(allowedRequest("process.setup", params)).toBe(false);
  expect(allowedRequest("setup.seen", { repo: "web", command: "bun install", exit_code: 1 })).toBe(true);
  expect(allowedRequest("setup.seen", { repo: "web", command: "bun install", exit_code: null })).toBe(true);
  for (const params of [{ repo: "web", command: "bun install" }, { repo: "web", command: "bun install", exit_code: 1, all: true }]) expect(allowedRequest("setup.seen", params)).toBe(false);
  expect(allowedRequest("process.run", { workspace: "w", repo: "web" })).toBe(false);
});

test("the phone reaches the weekly review's four calls with their own params only", () => {
  const key = "0190f1c2-0000-7000-8000-000000000000";
  expect(allowedRequest("reviews.info", {})).toBe(true);
  expect(allowedRequest("reviews.info", { refresh: true })).toBe(false);
  expect(allowedRequest("reviews.decide", { subject_ids: ["s"], fix: { kind: "code", repos: ["repo"], brief: "Fix it" }, action: "apply", note: null, idempotency_key: key })).toBe(true);
  expect(allowedRequest("reviews.decide", { subject_ids: ["s"], action: "apply", note: null, idempotency_key: key })).toBe(true);
  expect(allowedRequest("reviews.decide", { subject_ids: ["s"], action: "decline", note: "Not now", idempotency_key: key })).toBe(true);
  for (const params of [
    { subject_ids: [], action: "apply", note: null, idempotency_key: key },
    { subject_ids: ["s"], action: "withdraw", note: null, idempotency_key: key },
    { subject_ids: ["s"], action: "apply", note: "x".repeat(2001), idempotency_key: key },
    { subject_ids: ["s"], action: "apply", note: null },
    { subject_ids: ["s"], action: "apply", note: null, idempotency_key: key, origin: "mac" },
  ]) expect(allowedRequest("reviews.decide", params)).toBe(false);
  expect(allowedRequest("reviews.undo", { decision_id: key })).toBe(true);
  expect(allowedRequest("reviews.undo", { decision_id: key, force: true })).toBe(false);
  expect(allowedRequest("reviews.prepare_fix", { subject_id: "s" })).toBe(true);
  expect(allowedRequest("reviews.prepare_fix", {})).toBe(false);
  for (const method of ["reviews.refresh", "reviews.follow_up"]) expect(allowedRequest(method, {})).toBe(false);
});

test("the phone reads what waits, answers it, and merges one ready pull request at the commit it showed", () => {
  const allowed = (method: string, params: object) => allowedRequest(method, params);
  const pr = { repo: "web", branch: "jc/price" };
  const merge = { workspace: "w", pr, method: "squash", number: 7, base: "main", head: "a".repeat(40) };
  for (const [method, params] of [
    ["workspace.wait", { workspace: "c", timeout_secs: 0 }],
    ["routine.list", {}],
    ["routine.decide", { routine: "r", proposal: "p", accept: false, note: "known" }],
    ["inbox.later", {}],
    ["inbox.set_later", { key: "request:c", at: "2026-12-27T09:00:00Z", until: "2026-12-28T08:00:00Z" }],
    ["inbox.set_later", { key: "request:c" }],
    // An undo puts a reminder that had come back as it was: told already, or on one screen only.
    ["inbox.set_later", { key: "reminder:w", until: "2026-12-27T09:00:00Z", to_tell: [] }],
    ["inbox.set_later", { key: "reminder:w", until: "2026-12-27T09:00:00Z", to_tell: ["desktop", "phone"] }],
    ["pr.status", { workspace: "w" }],
    ["board.get", { workspace: "w" }],
    ["pr.describe", { workspace: "w", pr }],
    ["pr.merge_ready", merge],
  ] as const) expect([method, allowed(method, params)]).toEqual([method, true]);
  // A wait would hold one of the session's calls.
  for (const params of [{ workspace: "c" }, { workspace: "c", timeout_secs: 60 }]) expect(allowed("workspace.wait", params)).toBe(false);
  expect(allowed("routine.decide", { routine: "r", proposal: "p", accept: "yes" })).toBe(false);
  for (const to_tell of ["phone", null, ["watch"], [1], ["phone", "phone", "phone"]]) expect([to_tell, allowed("inbox.set_later", { key: "reminder:w", to_tell })]).toEqual([to_tell, false]);
  expect(allowed("pr.describe", { workspace: "w", pr: { ...pr, path: "/" } })).toBe(false);
  const others = [{ pr: "web" }, { pr: [pr] }, { head: undefined }, { head: "main" }, { base: undefined }, { number: undefined }, { number: "7" }, { method: "admin" }, { force: true }];
  for (const other of others) expect([other, allowed("pr.merge_ready", { ...merge, ...other })]).toEqual([other, false]);
  // The Mac's own merge, which leaves everything to the forge.
  expect(allowed("pr.merge", { workspace: "w", method: "squash", prs: [pr] })).toBe(false);
  for (const method of ["pr.create", "pr.overview", "routine.run", "routine.set_active", "routine.edit", "board.update"]) expect(allowed(method, { workspace: "w", routine: "r" })).toBe(false);
});

test("an answer too large for the session is refused in words, without closing it", async () => {
  const f = await fixture();
  await f.bridge.approve();
  expect((await f.request("board.get", { workspace: "w" })).error).toBe(REPLY_TOO_LARGE);
  expect((await f.request("workspace.list", {})).error).toBeUndefined();
});

test("the phone subscribes to a conversation or a workspace, never to the registry nor the Office", () => {
  const chat = { all: false, registry: false, workspaces: [], chats: ["c"], ephemeral: true, after_seq: 4 };
  expect(allowedRequest("events.subscribe", chat)).toBe(true);
  for (const more of [{ registry: true }, { office: true }, { design_participants: true }, { replay: { chats: 1 } }, { all: true }]) {
    expect([more, allowedRequest("events.subscribe", { ...chat, ...more })]).toEqual([more, false]);
  }
});

test("a review answer too large for the session is refused without closing it", async () => {
  const f = await fixture();
  await f.bridge.approve();
  expect((await f.request("reviews.info", {})).result).toMatchObject({ subjects: [{ id: "s" }] });
  const large = await fixture(false, true);
  await large.bridge.approve();
  expect((await large.request("reviews.info", {})).error).toBe(REVIEW_TOO_LARGE);
  expect((await large.request("workspace.list", {})).error).toBeUndefined();
});

test("the phone sends only bounded pieces and reads only named attachments", () => {
  const upload = "12345678-1234-1234-1234-123456789abc";
  const piece = { upload, size: 20 << 20, offset: 0, data: "a".repeat(512 * 1024) };
  expect(allowedRequest("attachment.upload", piece)).toBe(true);
  for (const change of [{ upload: "../x" }, { size: piece.size + 1 }, { size: -1 }, { offset: 1.5 },
    { offset: piece.size + 1 }, { offset: -1 }, { data: piece.data + "aaaa" }, { data: "!!!!" },
    { path: "x" }, { name: "x" }, { media_type: "x" }, { images: [] }, { workspace: "w" }]) {
    expect(allowedRequest("attachment.upload", { ...piece, ...change })).toBe(false);
  }
  const read = { workspace: "w", file: "photo.jpg", offset: 0 };
  expect(allowedRequest("attachment.read", read)).toBe(true);
  for (const change of [{ file: "../x" }, { file: ".hidden" }, { file: "x".repeat(256) }, { workspace: "" },
    { offset: -1 }, { offset: 1.2 }, { offset: (20 << 20) + 1 }, { upload }, { data: "a" }, { path: "x" }]) {
    expect(allowedRequest("attachment.read", { ...read, ...change })).toBe(false);
  }
  const shown = { chat: "c", message: "m", path: "/tmp/a shot.png", offset: 0, version: null };
  expect(allowedRequest("chat.image", shown)).toBe(true);
  expect(allowedRequest("chat.image", { ...shown, offset: 5, version: "1:2" })).toBe(true);
  for (const change of [{ chat: "" }, { message: "" }, { path: "" }, { path: "x".repeat(4097) }, { offset: -1 }, { offset: 1.2 },
    { version: "" }, { version: 1 }, { workspace: "w" }]) {
    expect(allowedRequest("chat.image", { ...shown, ...change })).toBe(false);
  }
});

test("only confirmed sends and first messages accept uploaded files without text", () => {
  const file = { upload: "12345678-1234-1234-1234-123456789abc", name: "photo.png", media_type: "image/png" };
  const chat = { chat: "c", client_id: "send", text: "" };
  expect(allowedRequest("chat.send", { ...chat, text: "hello", images: [file] })).toBe(false);
  for (const [method, params] of [["chat.send_confirmed", chat], ["workspace.create", { repos: ["r"], background: true }]] as const) {
    expect(allowedRequest(method, { ...params, images: Array(20).fill(file) })).toBe(true);
    for (const images of [[], Array(21).fill(file), [null], [{ name: "x" }], [{ ...file, upload: "x" }],
      [{ ...file, path: "/x" }], [{ ...file, data: "" }], [{ ...file, extra: true }],
      [{ ...file, name: "x".repeat(256) }], [{ ...file, media_type: 1 }]]) {
      expect(allowedRequest(method, { ...params, images })).toBe(false);
    }
  }
});

test("the tag replaces a large read only when the phone supplies the right one", async () => {
  const f = await fixture();
  await f.bridge.approve();
  const list = await f.request("chat.list", { workspace: "w", all: false });
  expect(list.tag).toBeString();
  f.phoneChannel.send({ type: "rpc", id: 100, method: "chat.list", params: { workspace: "w", all: false }, tag: list.tag });
  expect(await f.waitFor(message => message.id === 100)).toEqual({ type: "result", id: 100, unchanged: true, tag: list.tag });
  f.phoneChannel.send({ type: "rpc", id: 101, method: "chat.list", params: { workspace: "w", all: false }, tag: "stale" });
  expect((await f.waitFor(message => message.id === 101)).result).toEqual(list.result);
});

test("history and the first event before subscription confirmation both carry tool previews", async () => {
  const f = await fixture();
  await f.bridge.approve();
  const page = await f.request("events.history", { chat: "c", limit: 200, tail: true, light: true });
  expect(page.result.light).toBe(true);
  expect(page.result.events[0]).toMatchObject({ seq: 200, shortened: true });
  await f.request("events.subscribe", { all: false, registry: false, workspaces: [], chats: ["c"], ephemeral: true, light: true });
  const first = await f.waitFor(message => message.type === "event");
  expect(first.event.params.envelope).toEqual(page.result.events[0]);
});

test("only a phone that says it inflates is sent deflated replies", async () => {
  for (const inflates of [undefined, true]) {
    const f = await fixture();
    f.phoneChannel.send({ type: "check", ...(inflates && { inflates }) });
    await f.waitFor(message => message.type === "approval_required");
    await f.bridge.approve();
    let received = 0;
    const receive = f.phoneStream.receive.bind(f.phoneStream);
    f.phoneStream.receive = data => { received += (data as ArrayBuffer).byteLength; receive(data); };
    const { result } = await f.request("chat.list", { workspace: "w", all: false });
    expect(result.chats[0].title).toHaveLength(3000);
    if (inflates) expect(received).toBeLessThan(1000);
    else expect(received).toBeGreaterThan(3000);
  }
});
