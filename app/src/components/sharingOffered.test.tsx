// Every place of the app that shares, or reads what was shared: there with a share service, without
// a trace otherwise (docs/adr/sharing-hidden-without-a-service.md).

import { expect, spyOn } from "bun:test";
import type { ChatInfo, IdentityState, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { ChatView } from "@/lib/chat";
import { domTest } from "@/test/dom";

const file = import.meta.path;
const who = (can_share: boolean): IdentityState => ({ email: null, team_domain: null, member: false, can_sign_in: true, can_share });
const workspace = {
  id: "w1", slug: "shop", title: null, path: "/Users/me/chauffeur/workspaces/shop", branch: "me/shop", parent_id: null, state: "ready", activity: "idle",
  explore: false, tickets: [], worktrees: [], created_at: "2026-12-30T10:00:00Z", archived_at: null, unread: false, pinned: false, position: 0,
  running_tasks: 0, section_id: null, section: null,
} as unknown as WorkspaceInfo;
const design = {
  id: "d1", workspace_id: "w1", kind: "design", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: "Checkout", status: "idle", agent_session_id: null, created_at: "2026-12-30T10:00:00Z", running_tasks: 0, closed: false, last_activity_at: null, mcp_servers: [],
} as unknown as ChatInfo;

/** What the screen says of sharing: its words, and those of its hints, labels and placeholders. */
const said = () =>
  [...document.querySelectorAll("body *")]
    .flatMap((one) => [
      ...[...one.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent ?? ""),
      ...["title", "aria-label"].map((name) => one.getAttribute(name) ?? ""),
      // Not under what the field holds.
      (one as HTMLInputElement).value ? "" : (one.getAttribute("placeholder") ?? ""),
    ])
    .map((text) => text.trim())
    .filter((text) => /\bshar(e|es|ed|ing)\b|colleague|\bmention/i.test(text));

/** The app's state with a share service or without; null before the daemon said. */
async function known(can_share: boolean | null) {
  const { useApp } = await import("@/state/app");
  await act(async () => useApp.setState({ identity: can_share === null ? null : who(can_share) }));
}

domTest("the sidebar, its rail and a workspace's menu", file, async ({ render }) => {
  const { useApp } = await import("@/state/app");
  const { Sidebar } = await import("./Sidebar");
  const { Rail } = await import("./rail/Rail");
  useApp.setState({ workspacesLoaded: true, workspaces: { w1: workspace }, sections: [] });
  const menu = async () => {
    await act(async () => void document.querySelector('[data-workspace="shop"]')!.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((one) => one.textContent ?? "");
    await act(async () => void document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    return items.filter((item) => /shar/i.test(item));
  };
  await known(true);
  await render(<Sidebar />);
  expect(said()).toEqual(["Sharing", "Sign in with Google to share designs and workspaces"]);
  expect(await menu()).toEqual(["Share workspace…"]);
  for (const service of [false, null]) {
    await known(service);
    expect(said()).toEqual([]);
    expect(await menu()).toEqual([]);
  }
  await render(null);
  await render(<Rail />);
  expect(said()).toEqual([]);
  await known(true);
  expect(said()).toContain("Sharing");
});

domTest("a file of the workspace, and a document of a chat", file, async ({ render, click, until }) => {
  const { client, openFile, useApp } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const { FilesPanel } = await import("./FilesPanel");
  const { Deliverables } = await import("./Deliverables");
  const { DeliverableCard } = await import("./DeliverableCard");
  const report = ".chauffeur/artifacts/report/index.html";
  const call = spyOn(client, "call").mockImplementation((async (method: string, params: { path?: string }) => {
    if (method === "files.list") return { roots: [{ name: "web", repo: "web", files: ["NOTES.md"], truncated: false }] };
    if (method === "files.read") return { path: params.path, kind: "text", mime: null, text: "# Notes", base64: null, size: 7, version: "1", read_only: false, preview_url: params.path === report ? "http://preview.test/index.html" : null };
    if (method === "files.comments") return { path: params.path, comments: [], author: { name: "Me", email: "me@x.example" } };
    if (method === "files.share_state") return { chat: "file", configured: false, connection: { state: "off" }, past_reviewers: [], comments_rev: 0 };
    return {};
  }) as never);
  spyOn(client, "httpUrl").mockImplementation((route) => `http://daemon.test${route}`);
  const session = new WorkspaceSession("w1");
  useApp.setState({ connection: { status: "open", daemonVersion: "test" } });
  try {
    await known(false);
    openFile("w1", "web/NOTES.md");
    await render(<FilesPanel workspace={workspace} session={session} visible />);
    await until(() => document.querySelector('[data-testid="file-comments-toggle"]') !== null);
    expect(said()).toEqual([]);
    await known(true);
    expect(said()).toEqual(["Share", "Share this file alone with colleagues, live, for them to comment on it"]);

    await known(false);
    await render(
      <Deliverables workspaceId="w1" revision={0}>
        <DeliverableCard document={{ title: "Report", path: report, exports: [], kind: "document" }} streaming={false} />
      </Deliverables>,
    );
    await click('[aria-label="Open preview"], [data-testid="open-document"], button');
    await until(() => document.querySelector("iframe") !== null);
    expect(said()).toEqual([]);
    await known(true);
    expect(said()).toEqual(["Share"]);
  } finally {
    session.close();
    call.mockRestore();
  }
});

domTest("a design's canvas, whose questions are for the people it is shared with", file, async ({ render, until }) => {
  const { client, useApp } = await import("@/state/app");
  const { DesignCanvas } = await import("./design/DesignCanvas");
  const call = spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method === "design.canvas") return { dir: "/w/design", screens: [], canvas: null, error: null };
    if (method === "design.comments") return { comments: [], author: { name: "Me", email: "me@x.example" } };
    return {};
  }) as never);
  useApp.setState({ workspaces: { w1: workspace }, chats: { d1: design } });
  const canvas = () => ["canvas-comments", "canvas-share", "canvas-questions"].filter((id) => document.querySelector(`[data-testid="${id}"]`));
  try {
    await known(false);
    await render(<DesignCanvas chat={design} view={{ items: [], turns: 0 } as unknown as ChatView} />);
    await until(() => canvas().includes("canvas-comments"));
    expect(canvas()).toEqual(["canvas-comments"]);
    expect(said()).toEqual([]);
    await known(true);
    expect(canvas()).toEqual(["canvas-comments", "canvas-share", "canvas-questions"]);
  } finally { call.mockRestore(); }
});

domTest("a new workspace: what it imports, and a share's link opened from outside", file, async ({ render, click, fill }) => {
  const { client, openCreate, useApp } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const call = spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method === "repos.list") return { repos: [], default_repos: [], source: "local", error: null };
    if (method === "settings.get") return { linear: { enabled: false }, workspaces: {} };
    return {};
  }) as never);
  const kind = (name: string) => click(`[data-testid="kind-${name}"]`);
  const imports = () => ["import-workspace-button", "import-workspace-link", "import-design-button"].filter((id) => document.querySelector(`[data-testid="${id}"]`));
  try {
    await known(true);
    await render(<CreateWorkspaceDialog />);
    await act(async () => openCreate());
    expect(imports()).toEqual(["import-workspace-button"]);
    await known(false);
    expect(imports()).toEqual([]);
    expect(said()).toEqual([]);

    // A public Claude artifact needs no share service.
    await kind("design");
    await click('[data-testid="import-design-button"]');
    expect(said()).toEqual([]);
    await fill('[data-testid="import-design-link"]', "https://design.example.com/s/0123456789abcdef0123456789abcdef");
    expect(said()).toEqual([]);
    expect(document.body.textContent).toContain("Paste a public Claude artifact link");
    await act(async () => openCreate(false));

    // Someone who has a share service sent the link.
    const link = "https://share.example.com/w/0123456789abcdef0123456789abcdef";
    await act(async () => openCreate(true, false, null, link));
    expect(said()).toEqual(["This version of Chauffeur does not import shared workspaces. Open the link in your browser to read this one."]);
    expect(call.mock.calls.some(([method]) => method === "workspace.share_preview")).toBe(false);
    expect(useApp.getState().createOpen).toBe(true);
  } finally { call.mockRestore(); }
});
