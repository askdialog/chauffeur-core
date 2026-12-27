import { expect, spyOn } from "bun:test";
import type { ChatInfo, EventEnvelope, OpenRequest, SubscribeParams, WorkspaceInfo } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const file = import.meta.path;

const child = (id: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: "ws", state: "ready", activity: "needs_input", explore: false, weekly_review: false,
  tickets: [], port_base: 0, port_count: 0, created_at: `2026-12-27T10:00:0${id.length}Z`, archived_at: null, last_error: null, unread: false, pinned: false,
  position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [], ...fields,
});
const asks = (request_id: string, chat_id = "near-chat"): OpenRequest => ({ chat_id, request: { type: "permission_request", request_id, tool_name: "Bash", input: { command: "ls" }, title: null } });

const chat = (workspace_id: string, last_activity_at: string | null) =>
  ({ id: `${workspace_id}-chat`, workspace_id, agent: "codex", status: "needs_input", last_activity_at, mcp_servers: [] }) as unknown as ChatInfo;

type Read = OpenRequest[] | Error;

/** A daemon whose children wait on what `open` says, or on what a reading of it still under way will; `sent` lists what it was asked. */
async function daemon(open: Record<string, Read | Promise<Read>>) {
  const { client } = await import("./app");
  const followed: Array<{ params: SubscribeParams; send: (envelope: EventEnvelope) => void; closed: boolean }> = [];
  const subscribe = spyOn(client, "subscribe").mockImplementation((params, send) => {
    const entry = { params, send, closed: false };
    followed.push(entry);
    return { lastSeq: null, close: () => void (entry.closed = true) };
  });
  const sent: Array<[string, unknown]> = [];
  const reads = (workspace: string) => sent.filter(([method, params]) => method === "workspace.wait" && (params as { workspace: string }).workspace === workspace).length;
  const call = spyOn(client, "call").mockImplementation((async (method: string, params: { workspace: string }) => {
    sent.push([method, params]);
    if (method === "chat.respond") return {};
    const answer = await open[params.workspace];
    if (answer instanceof Error) throw answer;
    // Listed, a chat says when it last did something; `workspace.wait` leaves that out, and may answer first.
    if (method === "chat.list") {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { chats: [chat(params.workspace, "2026-12-27T10:01:00Z")] };
    }
    return { workspace: child(params.workspace), chats: [chat(params.workspace, null)], last_text: null, timed_out: false, open_requests: answer ?? [] };
  }) as never);
  return { client, followed, sent, reads, call, restore: () => { subscribe.mockRestore(); call.mockRestore(); } };
}

const event = (workspace: string, type: string) =>
  ({ seq: 1, ts: "2026-12-27T10:06:00Z", event: { scope: "chat", workspace_id: workspace, chat_id: "c", event: { type } } }) as unknown as EventEnvelope;
const relay = (workspace: string, connected: boolean) =>
  ({ seq: null, ts: "2026-12-27T10:06:00Z", event: { scope: "workspace", workspace_id: workspace, event: { type: "relay", machine: "worker-1", connected, error: null } } }) as unknown as EventEnvelope;

/** Shows what the hook reads, by child: each request's id. */
async function reader() {
  const { useRequestsByChild } = await import("./childRequests");
  const seen: { requests: Record<string, string[]>; times: Record<string, string[]> } = { requests: {}, times: {} };
  function Reader() {
    const read = useRequestsByChild("ws");
    seen.requests = Object.fromEntries(Object.entries(read).map(([id, requests]) => [id, requests.map((r) => r.item.requestId)]));
    seen.times = Object.fromEntries(Object.entries(read).map(([id, requests]) => [id, requests.map((r) => r.item.ts)]));
    return null;
  }
  return { seen, Reader };
}

domTest("each child's requests are followed on their own and read again as they change", file, async ({ render, until }) => {
  const open: Record<string, OpenRequest[]> = { near: [asks("p1")], "far-away": [asks("p2", "far-away-chat")] };
  const { followed, sent, restore } = await daemon(open);
  const { useApp } = await import("./app");
  const { act } = await import("react");
  const { seen, Reader } = await reader();
  try {
    useApp.setState({ workspaces: { near: child("near"), "far-away": child("far-away") } });
    await render(<Reader />);
    await until(() => Object.keys(seen.requests).length === 2);
    expect(seen.requests).toEqual({ near: ["p1"], "far-away": ["p2"] });
    await until(() => !!seen.times.near[0]);
    expect(seen.times.near).toEqual(["2026-12-27T10:01:00Z"]);
    expect(followed.map((f) => f.params.workspaces)).toEqual([["near"], ["far-away"]]);
    // The child's agent is known from there on.
    expect(useApp.getState().chats["near-chat"]?.agent).toBe("codex");
    // A login asked while the child already waits changes no status: it is read for itself.
    open.near = [asks("p1"), asks("s1")];
    // Its chat went on meanwhile, as the registry told: a subagent of it works. The first still waits since it was asked.
    await act(async () => useApp.setState((s) => ({ chats: { ...s.chats, "near-chat": chat("near", "2026-12-27T10:02:00Z") } })));
    await act(async () => followed[0].send(event("near", "session_request")));
    await until(() => seen.requests.near.length === 2);
    expect(seen.times.near).toEqual(["2026-12-27T10:01:00Z", "2026-12-27T10:02:00Z"]);
    // The chats known already are not listed again.
    expect(sent.filter(([method, params]) => method === "chat.list" && (params as { workspace: string }).workspace === "near")).toHaveLength(1);
    // Nothing it says while it waits is read.
    const before = seen.requests;
    await act(async () => followed[0].send(event("near", "assistant_text")));
    expect(seen.requests).toBe(before);
  } finally {
    restore();
  }
});

domTest("a child that comes or goes leaves the others followed as they were, and one is followed once whoever shows its requests", file, async ({ render, until }) => {
  const { followed, reads, restore } = await daemon({ near: [asks("p1")], "far-away": [asks("p2")] });
  const { useApp } = await import("./app");
  const { act } = await import("react");
  const [chat, pane] = [await reader(), await reader()];
  const waiting = (...ids: string[]) => act(async () => useApp.setState({ workspaces: Object.fromEntries(ids.map((id) => [id, child(id)])) }));
  const following = () => followed.filter((f) => !f.closed).map((f) => f.params.workspaces[0]);
  try {
    await waiting("near");
    await render(<><chat.Reader /><pane.Reader /></>);
    await until(() => !!chat.seen.requests.near && !!pane.seen.requests.near);
    expect([following(), reads("near")]).toEqual([["near"], 1]);
    await waiting("near", "far-away");
    await until(() => !!chat.seen.requests["far-away"] && !!pane.seen.requests["far-away"]);
    expect([following(), reads("near"), reads("far-away")]).toEqual([["near", "far-away"], 1, 1]);
    await waiting("near");
    expect([following(), reads("near"), Object.keys(pane.seen.requests)]).toEqual([["near"], 1, ["near"]]);
    // The view closed, its chat still follows it; the chat gone too, nobody does.
    await render(<><chat.Reader /></>);
    expect(following()).toEqual(["near"]);
    await render(<div />);
    expect(following()).toEqual([]);
  } finally {
    restore();
  }
});

domTest("a reading overtaken by a later one brings back no request answered since", file, async ({ render, until }) => {
  const [first, second] = [deferred<Read>(), deferred<Read>()];
  const open: Record<string, Promise<Read>> = { near: first.promise };
  const { followed, restore } = await daemon(open);
  const { useApp } = await import("./app");
  const { act } = await import("react");
  const { seen, Reader } = await reader();
  try {
    useApp.setState({ workspaces: { near: child("near") } });
    await render(<Reader />);
    // One of the two is answered elsewhere before the first reading ends.
    open.near = second.promise;
    await act(async () => followed[0].send(event("near", "request_resolved")));
    // Its chats are being listed too, as the registry tells of one.
    await act(async () => useApp.setState({ chats: { "near-chat": { ...chat("near", null), status: "working" } } }));
    await act(async () => second.resolve([asks("p2")]));
    await until(() => !!seen.requests.near);
    await act(async () => first.resolve([asks("p1"), asks("p2")]));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(seen.requests).toEqual({ near: ["p2"] });
    expect(useApp.getState().chats["near-chat"].status).toBe("working");
  } finally {
    restore();
  }
});

domTest("a child whose machine did not answer is read once it does, and followed anew on the machine it moves to", file, async ({ render, until }) => {
  const open: Record<string, Read> = { "far-away": new Error("worker-1 does not answer") };
  const { followed, restore } = await daemon(open);
  const { useApp } = await import("./app");
  const { act } = await import("react");
  const { seen, Reader } = await reader();
  const on = (moved_to?: string) => act(async () => useApp.setState({ workspaces: { "far-away": child("far-away", { moved_to }) } }));
  try {
    await on("worker-1");
    await render(<Reader />);
    // Said to have none that can be answered here, rather than left out.
    await until(() => !!seen.requests["far-away"]);
    expect(seen.requests).toEqual({ "far-away": [] });
    // Only an ephemeral subscription is told that the machine answers again.
    expect(followed.map((f) => f.params.ephemeral)).toEqual([true]);
    open["far-away"] = [asks("p1")];
    await act(async () => followed[0].send(relay("far-away", false)));
    expect(seen.requests).toEqual({ "far-away": [] });
    await act(async () => followed[0].send(relay("far-away", true)));
    await until(() => seen.requests["far-away"]?.length === 1);
    // Gone again for a moment: what is known of it stays.
    open["far-away"] = new Error("worker-1 does not answer");
    await act(async () => followed[0].send(relay("far-away", true)));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(seen.requests).toEqual({ "far-away": ["p1"] });
    await on();
    expect(followed.map((f) => [f.closed, f.params.ephemeral])).toEqual([[true, true], [false, false]]);
  } finally {
    restore();
  }
});

domTest("an answer given elsewhere first is no error, another refusal is", file, async () => {
  const { call, restore } = await daemon({});
  const { RpcCallError } = await import("@/lib/rpc");
  const { useToasts } = await import("./toasts");
  const { answerRequest } = await import("./childRequests");
  const { childRequests } = await import("@/lib/childRequests");
  const [request] = childRequests({ workspace: child("promo"), open_requests: [asks("p1")] });
  const allow = { type: "allow", always: false } as const;
  try {
    expect(await answerRequest(request, allow)).toBe(true);
    expect(call.mock.calls.at(-1)).toEqual(["chat.respond", { chat: "near-chat", request_id: "p1", response: allow }] as never);
    call.mockImplementation(async () => { throw new RpcCallError("chat.respond", { code: 404, message: "no open request p1 in this chat: do not send the answer again as a message" }); });
    expect(await answerRequest(request, allow)).toBe(true);
    call.mockImplementation(async () => { throw new RpcCallError("chat.respond", { code: 503, message: "worker-1 does not answer" }); });
    expect(await answerRequest(request, allow)).toBe(false);
    expect(useToasts.getState().toasts.map((t) => [t.level, t.message])).toEqual([
      ["info", "It no longer waits: it was answered elsewhere, or withdrawn."],
      ["error", "Could not answer: worker-1 does not answer"],
    ]);
  } finally {
    restore();
  }
});
