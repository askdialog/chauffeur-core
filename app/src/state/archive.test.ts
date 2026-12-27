import { expect, spyOn } from "bun:test";
import type { EventEnvelope, WorkspaceInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("an archive failure offers to retry the same workspace without forcing it", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  const { useToasts } = await import("./toasts");
  const archiving = { id: "workspace-1", slug: "my-workspace", state: "archiving" } as WorkspaceInfo;
  const failed: WorkspaceInfo = { ...archiving, state: "cleanup_failed", last_error: "Git index is locked" };
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const rpc = spyOn(client, "call").mockImplementation(async () => archiving);

  try {
    startApp();
    const onRegistry = subscribe.mock.calls[0][1];
    function announce(workspace: WorkspaceInfo) {
      const envelope: EventEnvelope = {
        seq: null,
        ts: "2026-11-19T12:00:00Z",
        event: { scope: "registry", event: { type: "workspace_upserted", workspace } },
      };
      onRegistry(envelope);
    }

    announce(archiving);
    announce(failed);
    const [failure] = useToasts.getState().toasts;
    expect(failure.message).toContain("Git index is locked");
    expect(failure.action?.label).toBe("Retry archive");
    await failure.action?.run();
    expect(rpc.mock.calls).toEqual([["workspace.archive", { workspace: failed.id, force: false, background: true }]]);
    expect(useApp.getState().workspaces[failed.id].state).toBe("archiving");
  } finally {
    rpc.mockRestore();
    subscribe.mockRestore();
    start.mockRestore();
  }
});

domTest("a workspace archived behind a page gives way without its neighbour being looked at", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
    ({ id, slug: id, state: "ready", activity: "idle", unread: false, position: 0, created_at: "2026-12-27T08:00:00Z", ...more }) as WorkspaceInfo;
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const rpc = spyOn(client, "call").mockImplementation((async () => ({})) as never);
  try {
    startApp();
    const announce = (workspace: WorkspaceInfo) =>
      subscribe.mock.calls[0][1]({ seq: null, ts: "2026-12-27T12:00:00Z", event: { scope: "registry", event: { type: "workspace_upserted", workspace } } });
    const seen = () => rpc.mock.calls.filter(([method]) => method === "workspace.seen");
    const workspaces = { left: ws("left", { position: 2 }), next: ws("next", { position: 1, unread: true }) };
    useApp.setState({ page: "inbox", selectedId: "left", workspaces });
    announce({ ...workspaces.left, state: "archiving" });
    expect(useApp.getState()).toMatchObject({ page: "inbox", selectedId: "next" });
    expect(seen()).toEqual([]);
    // Without a page over it, the neighbour shows.
    useApp.setState({ page: null, selectedId: "left", workspaces });
    announce({ ...workspaces.left, state: "archiving" });
    expect(useApp.getState()).toMatchObject({ page: null, selectedId: "next" });
    expect(seen()).toEqual([["workspace.seen", { workspace: "next" }]]);
  } finally {
    rpc.mockRestore();
    subscribe.mockRestore();
    start.mockRestore();
  }
});

domTest("a review archived by the weekly one says nothing, and one being read stays shown", import.meta.path, async () => {
  const { archiveWorkspace, client, selectWorkspace, startApp, useApp } = await import("./app");
  const { useToasts } = await import("./toasts");
  const start = spyOn(client, "start").mockImplementation(() => {});
  const subscribe = spyOn(client, "subscribe");
  const rpc = spyOn(client, "call").mockImplementation(async () => ({}) as never);

  try {
    useToasts.setState({ toasts: [] });
    startApp();
    const onRegistry = subscribe.mock.calls[0][1];
    const announce = (workspace: WorkspaceInfo) =>
      onRegistry({ seq: null, ts: "2026-12-20T18:30:00Z", event: { scope: "registry", event: { type: "workspace_upserted", workspace } } });
    const review = { id: "review", slug: "daily-review-2026-12-14", state: "ready", daily_review_date: "2026-12-14", created_at: "2026-12-14T18:00:00Z" } as WorkspaceInfo;
    const other = { id: "other", slug: "other", state: "ready", created_at: "2026-12-10T10:00:00Z" } as WorkspaceInfo;
    announce(other);
    announce(review);
    selectWorkspace(review.id);

    announce({ ...review, state: "archiving" });
    announce({ ...review, state: "archived", archived_at: "2026-12-20T18:31:00Z" });
    expect(useToasts.getState().toasts).toEqual([]);
    expect(useApp.getState().selectedId).toBe(review.id);

    // Archived by the user, it says so as any workspace does.
    announce(review);
    rpc.mockImplementation(async () => ({ ...review, state: "archiving" }) as never);
    expect(await archiveWorkspace(review)).toBeNull();
    announce({ ...review, state: "archived", archived_at: "2026-12-20T18:31:30Z" });
    expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["daily-review-2026-12-14 archived"]);
    expect(useApp.getState().selectedId).not.toBe(review.id);
    useToasts.setState({ toasts: [] });

    // An ordinary workspace still says it, and gives way to its neighbour.
    selectWorkspace(other.id);
    announce({ ...other, state: "archiving" });
    announce({ ...other, state: "archived", archived_at: "2026-12-20T18:32:00Z" });
    expect(useToasts.getState().toasts.map((toast) => toast.message)).toEqual(["other archived"]);
    expect(useApp.getState().selectedId).not.toBe(other.id);
  } finally {
    rpc.mockRestore();
    subscribe.mockRestore();
    start.mockRestore();
  }
});
