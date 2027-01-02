// Every place of the app that shares, or reads what was shared: there with a share service, without
// a trace otherwise (docs/adr/sharing-hidden-without-a-service.md).

import { expect, spyOn } from "bun:test";
import type { ChatInfo, IdentityState, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { ChatView } from "@/lib/chat";
import { domTest } from "@/test/dom";
import { repo } from "@/test/repos";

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
    expect(said()).toEqual(["Share"]);
    expect(document.querySelector('[data-testid="file-share"]')?.getAttribute("title")).toBe("Invite people to read and comment on this file");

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

domTest("the + of a workspace's chats", file, async ({ render, until }) => {
  const { client, useApp } = await import("@/state/app");
  const { WorkspaceSession } = await import("@/state/session");
  const { ChatPanel } = await import("./chat/ChatPanel");
  const chat = { ...design, kind: "chat" } as ChatInfo;
  const call = spyOn(client, "call").mockImplementation((async (method: string) => (method === "chat.list" ? { chats: [chat] } : {})) as never);
  useApp.setState({ connection: { status: "open", daemonVersion: "test" }, workspaces: { w1: workspace }, chats: { d1: chat }, selectedChat: { w1: "d1" } });
  const session = new WorkspaceSession("w1");
  const offers = async () => {
    await act(async () => document.querySelector<HTMLElement>('[data-testid="new-chat-menu"]')!.click());
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((one) => one.textContent ?? "");
    await act(async () => void document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    return items.map((item) => item.replace(/An agent.*|A design.*/, "").trim());
  };
  try {
    await known(false);
    await render(<ChatPanel workspace={workspace} session={session} />);
    await until(() => document.querySelector('[data-testid="new-chat-menu"]') !== null);
    expect((await offers()).filter((item) => /shar/i.test(item))).toEqual([]);
    expect(said()).toEqual([]);
    await known(true);
    expect((await offers()).filter((item) => /shar/i.test(item))).toHaveLength(1);
  } finally {
    session.close();
    call.mockRestore();
  }
});

/** The new workspace's form over a daemon that lists one repo. */
async function form() {
  const { client, openCreate, useApp } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  useApp.setState({ sections: [], workspaces: {}, chats: {}, models: [], loadout: [], repos: [repo("shop-web", true)] });
  const shared = { title: "Shop", owner: { name: "Alice", email: "alice@x.example" }, chats: 1, designs: 0, notes: 0 };
  const call = spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method === "settings.get") return { linear: { enabled: false }, workspaces: {} };
    if (method === "commands.list") return { commands: [] };
    if (method === "workspace.share_preview") return { ...shared };
    if (method === "workspace.create") return { workspace, chat: null };
    return {};
  }) as never);
  const asked = (method: string) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>);
  return { CreateWorkspaceDialog, asked, call, openCreate, shared };
}
const create = () => document.querySelector<HTMLButtonElement>('[data-testid="create-workspace"]')!;

domTest("a new workspace, and what it can import", file, async ({ render, click, fill }) => {
  const { CreateWorkspaceDialog, asked, call, openCreate } = await form();
  const imports = () => ["import-workspace-button", "import-workspace-link", "import-design-button"].filter((id) => document.querySelector(`[data-testid="${id}"]`));
  try {
    await known(true);
    await render(<CreateWorkspaceDialog />);
    await act(async () => openCreate());
    expect(imports()).toEqual(["import-workspace-button"]);
    await known(false);
    expect(imports()).toEqual([]);
    expect(said()).toEqual([]);

    // A public Claude artifact needs no share service; the link of a shared design is refused.
    await click('[data-testid="kind-design"]');
    await click('[data-testid="import-design-button"]');
    expect(said()).toEqual([]);
    await fill('[data-testid="import-design-link"]', "https://design.example.com/s/0123456789abcdef0123456789abcdef");
    expect(document.body.textContent).toContain("Paste a public Claude artifact link");
    await act(async () => create().click());
    expect(document.querySelector('[data-testid="create-error"]')?.textContent).toBe("Paste a public Claude artifact link, or close the import.");
    expect(said()).toEqual([]);
    expect(asked("workspace.create")).toEqual([]);
  } finally { call.mockRestore(); }
});

domTest("the link of a shared workspace, opened from outside, is imported or holds the creation", file, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, call, openCreate } = await form();
  const link = "https://share.example.com/w/0123456789abcdef0123456789abcdef";
  const { useApp } = await import("@/state/app");
  const signedIn = (can_share: boolean) => act(async () => useApp.setState({ identity: { ...who(can_share), email: "me@x.example" } }));
  // Longer than the form waits before it reads a share.
  const aMoment = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 400))));
  const submitted = async () => {
    await act(async () => create().click());
    await act(async () => void document.querySelector('[data-testid="first-prompt"]')?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })));
    return asked("workspace.create");
  };
  try {
    await render(<CreateWorkspaceDialog />);
    await act(async () => openCreate(true, false, null, link));
    await until(() => document.querySelector('[data-repo-chip="shop-web"]') !== null);
    // Before the daemon said: nothing is promised, nothing is created without it.
    await aMoment();
    expect([said(), asked("workspace.share_preview"), await submitted()]).toEqual([[], [], []]);
    // No service: said, and held until the import is closed.
    await signedIn(false);
    await aMoment();
    expect(said()).toEqual(["This version of Chauffeur does not import shared workspaces. Open the link in your browser to read this one."]);
    expect([asked("workspace.share_preview"), await submitted()]).toEqual([[], []]);
    // A service: read, then imported.
    await signedIn(true);
    await until(() => document.querySelector('[data-testid="share-preview"]') !== null);
    expect((await submitted())[0]).toMatchObject({ workspace_share: link, repos: ["shop-web"] });

    await act(async () => openCreate(true, false, null, link));
    await signedIn(false);
    await until(() => document.querySelector('[data-repo-chip="shop-web"]') !== null);
    await click('[aria-label="Do not import"]');
    const before = asked("workspace.create").length;
    await act(async () => create().click());
    expect(asked("workspace.create").slice(before)).toMatchObject([{ workspace_share: undefined, repos: ["shop-web"] }]);
  } finally { call.mockRestore(); }
});

domTest("a shared workspace's designs are said to come without their canvas", file, async ({ render, until }) => {
  const { CreateWorkspaceDialog, call, openCreate, shared } = await form();
  const { useApp } = await import("@/state/app");
  const preview = () => document.querySelector('[data-testid="share-preview-designs"]')?.textContent ?? null;
  try {
    await render(<CreateWorkspaceDialog />);
    await act(async () => useApp.setState({ identity: { ...who(true), email: "me@x.example" } }));
    for (const [chats, designs, said] of [
      [3, 0, null],
      [3, 1, "1 of them is a design: only what was said comes, not the canvas, its pages or its screens. Ask Alice to share the design itself for them."],
      [1, 1, "It is a design: only what was said comes, not the canvas, its pages or its screens. Ask Alice to share the design itself for them."],
    ] as const) {
      Object.assign(shared, { chats, designs });
      await act(async () => openCreate(true, false, null, `https://share.example.com/w/0123456789abcdef0123456789abcd${chats}${designs}`));
      await until(() => document.querySelector('[data-testid="share-preview"]')?.textContent?.includes(`${chats} conversation`) === true);
      expect(preview()).toBe(said);
      await act(async () => openCreate(false));
    }
    // One's own.
    await act(async () => useApp.setState({ identity: { ...who(true), email: "Alice@x.example" } }));
    await act(async () => openCreate(true, false, null, "https://share.example.com/w/0123456789abcdef0123456789abcdef"));
    await until(() => preview() !== null);
    expect(preview()).toContain("Share the design itself for them.");
  } finally { call.mockRestore(); }
});
