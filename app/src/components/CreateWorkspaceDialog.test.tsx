import { expect, spyOn } from "bun:test";
import type { ChatInfo, ReposListResult, SectionInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { deferred, domTest } from "@/test/dom";
import { repo } from "@/test/repos";

const workspace: WorkspaceInfo = {
  id: "ws", slug: "ws", title: null, path: "/tmp/ws", branch: "ws", parent_id: null,
  state: "ready", activity: "idle", explore: false, weekly_review: false, tickets: [], port_base: 0, port_count: 0,
  created_at: "2026-11-16T00:00:00Z", archived_at: null, last_error: null, unread: false,
  pinned: false, position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [],
};
const chat: ChatInfo = {
  id: "source", workspace_id: workspace.id, kind: "chat", agent: "claude", model: "claude-opus-5-5", effort: null,
  fast: false, ultracode: false, permission_mode: "auto", title: null, status: "idle", agent_session_id: null,
  created_at: workspace.created_at, running_tasks: 0, closed: false, last_activity_at: null, mcp_servers: [],
};
const rule = { parent_agent: "claude", parent_model: "opus", child_agent: "codex", child_model: "gpt" };
const settings = { linear: { enabled: false }, workspaces: {}, child_models: { enabled: true, rules: [rule] } };
const submit = '[data-testid="create-workspace"]';

domTest("a retry keeps its initiating chat and distinguishes a rule from an explicit pick", import.meta.path, async ({ render, click, until }) => {
  const { client, useApp, openCreate } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const loaded = deferred<typeof settings>();
  const tabs = deferred<ChatInfo[]>();
  const catalog = [{ agent: "claude" as const, error: null, models: [{
    id: "opus", resolved: "claude-opus-5-5", name: "Opus", is_default: true,
    description: "", supports_fast: false, efforts: [], default_effort: null,
  }] }];
  const catalogLoaded = deferred<typeof catalog>();
  const favorite = { agent: "claude" as const, model: "sonnet", effort: "high", fast: true };
  useApp.setState({
    workspaces: { ws: workspace }, selectedId: "ws", chats: {}, repos: [repo("shop", true)],
    loadout: [favorite], selectedChat: { ws: "source" }, models: null,
  });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "chat.list") return { chats: await tabs.promise };
    if (method === "settings.get") return loaded.promise;
    if (method === "workspace.create") return { workspace: { ...workspace, id: "child" }, chat: null };
    if (method === "models.list") return { agents: await catalogLoaded.promise };
    if (method === "commands.list") return { commands: [] };
    return {};
  });
  try {
    openCreate(true, false, "ws");
    await render(<CreateWorkspaceDialog />);
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => loaded.resolve(settings));
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => tabs.resolve([chat]));
    expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(true);
    await act(async () => catalogLoaded.resolve(catalog));
    await until(() => document.body.textContent?.includes("Parent exception: Claude · Opus") === true);
    expect(document.querySelector('[data-testid="model-picker"]')?.textContent).toContain("gpt");
    await click(submit);
    const params = () => call.mock.calls.filter(([method]) => method === "workspace.create").at(-1)?.[1];
    expect(params()).toMatchObject({ parent: "ws", parent_chat_id: "source" });
    expect(params()).not.toHaveProperty("agent");
    const draft = useApp.getState().creations.child;
    expect(draft.choice).toBeNull();
    await act(async () => useApp.setState({ createRetry: { draft, error: "setup failed" }, createOpen: true }));
    await until(() => document.body.textContent?.includes("Parent exception: Claude · Opus") === true);
    await click('[data-testid="model-picker"]');
    await click('[data-popover] [role="option"]');
    await click(submit);
    expect(params()).toMatchObject({ parent_chat_id: "source", ...favorite });
    const overridden = useApp.getState().creations.child;
    expect(overridden.choice).toEqual(favorite);
    await act(async () => useApp.setState({ createRetry: { draft: overridden, error: "setup failed" }, createOpen: true }));
    await until(() => document.body.textContent?.includes("Model overridden") === true);
    await click(submit);
    expect(params()).toMatchObject({ parent_chat_id: "source", ...favorite });

    await act(async () => openCreate(true, false, "ws"));
    await click(submit);
    expect(params()).toMatchObject({ ...favorite });
    expect(params()).toMatchObject({ parent_chat_id: undefined });
  } finally { call.mockRestore(); }
});

domTest("a child without a selected parent chat previews its own default and leaves fallbacks to the daemon", import.meta.path, async ({ render, click, until }) => {
  const { client, useApp, openCreate } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  const primary = { agent: "codex", model: "sol", effort: "medium", fast: true };
  const chatDefault = { agent: "claude" as const, model: "sonnet", fast: false };
  useApp.setState({ workspaces: { ws: workspace }, selectedId: null, chats: {}, models: [], loadout: [chatDefault], repos: [repo("shop", true)] });
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "settings.get") return {
      ...settings, chat_default: chatDefault,
      child_models: { enabled: true, rules: [], default: primary, fallbacks: [chatDefault] },
    };
    if (method === "workspace.create") return { workspace: { ...workspace, id: "child" }, chat: null };
    if (method === "commands.list") return { commands: [] };
    return {};
  });
  try {
    openCreate(true, false, "ws");
    await render(<CreateWorkspaceDialog />);
    await until(() => document.body.textContent?.includes("Fallbacks enabled") === true);
    expect(document.querySelector('[data-testid="model-picker"]')?.textContent).toContain("sol");
    await click(submit);
    const params = call.mock.calls.find(([method]) => method === "workspace.create")?.[1];
    expect(params).toMatchObject({ parent: "ws" });
    for (const key of ["agent", "model", "effort", "fast"]) expect(params).not.toHaveProperty(key);
  } finally { call.mockRestore(); }
});

const checkout: SectionInfo = { id: "checkout", name: "Checkout", folded: false, repos: ["shop-web", "shop-api"] };
const later: SectionInfo = { id: "later", name: "Later", folded: false };
const field = '[data-testid="section-button"]';
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const chips = () => [...document.querySelectorAll("[data-repo-chip]")].map((chip) => chip.getAttribute("data-repo-chip"));
const options = () => [...document.querySelectorAll('[aria-label="Section"] [role="option"]')].map((option) => option.textContent);
const blocked = () => document.querySelector<HTMLButtonElement>(submit)?.disabled;
/** Presses a key where the focus is; true when it was taken, and does nothing more in the browser. */
const press = async (key: string, metaKey = false) => {
  const event = new window.KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true });
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
  return event.defaultPrevented;
};

/** "New workspace" open with these sections, `shop-web` the default repo; `asked` gives what the daemon was called with. */
async function withSections(sections: SectionInfo[]) {
  const { client, openCreate, useApp } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("./CreateWorkspaceDialog");
  useApp.setState({ sections, workspaces: {}, chats: {}, models: [], loadout: [], repos: [repo("shop-web", true), repo("shop-api"), repo("analytics")] });
  const rpc = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "settings.get") return { linear: { enabled: false }, workspaces: {} };
    if (method === "commands.list") return { commands: [] };
    if (method === "workspace.create") return { workspace: { ...workspace, id: "new" }, chat: null };
    return {};
  });
  const asked = (wanted: string) => rpc.mock.calls.filter(([method]) => method === wanted).map(([, params]) => params);
  /** What was asked of the sidebar's sections apart from the creations, which file their workspace. */
  const alsoAsked = () => rpc.mock.calls.filter(([method]) => /^section\.|set_section/.test(method));
  openCreate();
  return { CreateWorkspaceDialog, alsoAsked, asked, openCreate, rpc, useApp };
}

domTest("a new workspace goes in the section chosen, with its repos, and the next one starts without a choice", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, alsoAsked, asked, openCreate, rpc } = await withSections([later, { ...checkout, folded: true }]);
  try {
    await render(<CreateWorkspaceDialog />);
    expect(text(field)).toBe("Choose a section");
    expect(text('[data-testid="section-note"]')).toBe("otherwise it goes to Workspaces");
    await click(field);
    expect(options()).toEqual(["Nonein Workspaces", "Later0 workspaces", "Checkout0 workspaces", "New section…"]);
    expect(document.querySelector('[data-value="none"]')?.getAttribute("aria-selected")).toBe("true");
    await click('[data-value="checkout"]');
    expect(text(field)).toBe("Checkout");
    expect(text('[data-testid="section-note"]')).toBeNull();
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    // Said once, beside the chips.
    expect(text('[data-repo-chip="shop-api"]')).toBe("shop-api");
    expect(text('[data-testid="section-repos"]')).toBe("shop-api comes from Checkout");
    // Another section takes back what this one had added, and only that.
    await click(field);
    await click('[data-value="later"]');
    expect(chips()).toEqual(["shop-web"]);
    await click(field);
    await click('[data-value="checkout"]');
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "section", id: "checkout" }, repos: ["shop-web", "shop-api"] }]);
    // As from the section's own plus: the new workspace shows in the sidebar.
    expect(alsoAsked()).toEqual([["section.fold", { section: "checkout", folded: false }]]);

    await act(async () => openCreate());
    expect(text(field)).toBe("Choose a section");
    expect(chips()).toEqual(["shop-web"]);
    // Taken out of its section by its own button.
    await click(field);
    await click('[data-value="checkout"]');
    await click('[aria-label="Clear the section"]');
    expect(text(field)).toBe("Choose a section");
    expect(chips()).toEqual(["shop-web"]);
  } finally { rpc.mockRestore(); }
});

domTest("a new section is made by the creation itself, never by Add alone", import.meta.path, async ({ render, click, fill, until }) => {
  // With no section at all, the row still offers one.
  const { CreateWorkspaceDialog, alsoAsked, asked, openCreate, rpc } = await withSections([]);
  const nameIt = async (name: string) => {
    await click(field);
    expect(options()).toEqual(["Nonein Workspaces", "New section…"]);
    await click('[data-value="new"]');
    expect(document.activeElement?.getAttribute("data-testid")).toBe("section-name");
    await fill('[data-testid="section-name"]', name);
  };
  try {
    await render(<CreateWorkspaceDialog />);
    await nameIt("  Back   end ");
    await click('[data-testid="section-add"]');
    expect(text(field)).toBe("Back end");
    expect(text('[data-testid="section-note"]')).toBe("new, created with the workspace");
    await act(async () => openCreate(false));

    await act(async () => openCreate());
    await nameIt("Payments");
    await click('[data-testid="section-cancel"]');
    expect(text(field)).toBe("Choose a section");
    await nameIt("Payments");
    // Typed and not added yet: creating the workspace adds it.
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "new", name: "Payments" }, repos: ["shop-web"] }]);
    expect(alsoAsked()).toEqual([]);
  } finally { rpc.mockRestore(); }
});

domTest("a name the sidebar already has is refused beside the field, and holds the creation", import.meta.path, async ({ render, click, fill }) => {
  const { CreateWorkspaceDialog, asked, rpc, useApp } = await withSections([checkout]);
  try {
    await render(<CreateWorkspaceDialog />);
    await click(field);
    await click('[data-value="new"]');
    for (const [name, problem] of [["checkout", "A section is already named Checkout"], ["Pinned", "already a heading of the sidebar"]]) {
      await fill('[data-testid="section-name"]', name);
      expect(text('[data-testid="section-problem"]')).toContain(problem);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="section-add"]')?.disabled).toBe(true);
      expect(blocked()).toBe(true);
      await press("Enter");
      await press("Enter", true);
      expect(document.querySelector('[data-testid="section-name"]')).not.toBeNull();
      expect(asked("workspace.create")).toEqual([]);
    }
    await fill('[data-testid="section-name"]', "Payments");
    expect(text('[data-testid="section-problem"]')).toBeNull();
    await click('[data-testid="section-add"]');
    expect(blocked()).toBe(false);
    // Taken from another window since.
    await act(async () => useApp.setState({ sections: [checkout, { id: "p", name: "payments", folded: false }] }));
    expect(text('[data-testid="section-problem"]')).toContain("A section is already named payments");
    expect(blocked()).toBe(true);
    await click(submit);
    expect(asked("workspace.create")).toEqual([]);
  } finally { rpc.mockRestore(); }
});

domTest("repos the section does not take are said beside it and hold the creation, until one click makes them fit", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc } = await withSections([checkout]);
  try {
    await render(<CreateWorkspaceDialog />);
    await click(field);
    await click('[data-value="checkout"]');
    expect(blocked()).toBe(false);
    await click('[data-testid="add-repo"]');
    await until(() => !!document.querySelector('[data-repo="analytics"]'));
    await click('[data-repo="analytics"]');
    expect(text('[data-testid="section-problem"]')).toBe("Checkout takes exactly shop-web and shop-api: remove analytics, or choose another section.");
    expect(blocked()).toBe(true);
    await click('[aria-label="Remove shop-web"]');
    expect(text('[data-testid="section-fix"]')).toBe("add shop-web and remove analytics");
    await click(submit);
    expect(asked("workspace.create")).toEqual([]);
    await click('[data-testid="section-fix"]');
    expect(text('[data-testid="section-problem"]')).toBeNull();
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    expect(blocked()).toBe(false);
  } finally { rpc.mockRestore(); }
});

const analytics: SectionInfo = { id: "analytics", name: "analytics", folded: false, repos: ["analytics"] };

domTest("default repos nobody touched give way to the section chosen without a warning, and come back when it is left", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc, useApp } = await withSections([later, checkout, analytics]);
  const choose = async (value: string) => {
    await click(field);
    await click(`[data-value="${value}"]`);
  };
  const row = () => ({ repos: chips(), warning: text('[data-testid="section-problem"]'), note: text('[data-testid="section-repos"]'), blocked: blocked() });
  const inAnalytics = { repos: ["analytics"], warning: null, note: "analytics comes from its section", blocked: false };
  const untouched = { repos: ["shop-web", "shop-api"], warning: null, note: null, blocked: false };
  try {
    useApp.setState({ repos: [repo("shop-web", true), repo("shop-api", true), repo("analytics"), repo("storybook")] });
    await render(<CreateWorkspaceDialog />);
    await choose("later");
    expect(row()).toEqual(untouched);
    await choose("analytics");
    expect(row()).toEqual(inAnalytics);
    await choose("none");
    expect(row()).toEqual(untouched);
    await choose("analytics");
    await click('[aria-label="Clear the section"]');
    expect(row()).toEqual(untouched);
    await choose("analytics");
    // A section that takes them: they are there by default, not from it.
    await choose("checkout");
    expect(row()).toEqual(untouched);
    await choose("analytics");
    await choose("new");
    expect(row()).toEqual(untouched);
    await click('[data-testid="section-cancel"]');
    expect(row()).toEqual(inAnalytics);

    // What the user picks is said, and nothing else; from then on the repos are theirs.
    await click('[data-testid="add-repo"]');
    await until(() => !!document.querySelector('[data-repo="storybook"]'));
    await click('[data-repo="storybook"]');
    expect(row()).toMatchObject({ repos: ["analytics", "storybook"], warning: "analytics takes its own repo alone: remove storybook, or choose another section.", blocked: true });
    await choose("none");
    expect(chips()).toEqual(["storybook"]);
    await choose("analytics");
    await click('[data-testid="section-fix"]');
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "section", id: "analytics" }, repos: ["analytics"] }]);
  } finally { rpc.mockRestore(); }
});

domTest("a default repo removed and picked again, and repos a caller chose, do not give way to a section", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, openCreate, rpc } = await withSections([analytics]);
  const { prefillCreate } = await import("@/state/app");
  const chooseAnalytics = async () => {
    await click(field);
    await click('[data-value="analytics"]');
    return text('[data-testid="section-fix"]');
  };
  try {
    await render(<CreateWorkspaceDialog />);
    await click('[aria-label="Remove shop-web"]');
    await click('[data-testid="add-repo"]');
    await until(() => !!document.querySelector('[data-repo="shop-web"]'));
    await click('[data-repo="shop-web"]');
    expect(await chooseAnalytics()).toBe("remove shop-web");
    await act(async () => openCreate(false));
    await act(async () => prefillCreate("Keep the promo code", { repos: ["shop-web"] }));
    expect(chips()).toEqual(["shop-web"]);
    expect(await chooseAnalytics()).toBe("remove shop-web");
  } finally { rpc.mockRestore(); }
});

domTest("a repo two linked tickets name, each its own way, is chosen once and stays while one of them is linked", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc } = await withSections([checkout]);
  const issue = (identifier: string, repos: string[]) => ({ id: identifier, identifier, title: identifier, url: "", branch_name: null, state: null, state_type: null, repos });
  const answer = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (method, params) =>
    method === "linear.search" ? { issues: [issue("ABC-1", ["shop-api"]), issue("ABC-2", ["Shop-API", "acme/shop-web"])], milestones: [] } : answer(method, params));
  const link = async (ticket: string) => {
    if (!document.querySelector('[data-testid="ticket-popover"]')) await click('[data-testid="link-ticket"]');
    await until(() => !!document.querySelector(`[data-ticket="${ticket}"]`));
    await act(async () => { document.querySelector(`[data-ticket="${ticket}"]`)?.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
  };
  try {
    await render(<CreateWorkspaceDialog />);
    await link("ABC-1");
    await link("ABC-2");
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    expect(text('[data-testid="section-note"]')).toBe("otherwise it goes to Checkout, which matches these repos");
    expect(text('[data-repo-chip="shop-api"]')).toBe("shop-api· ABC-1");
    await click('[aria-label="Remove ABC-1"]');
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    expect(text('[data-repo-chip="shop-api"]')).toBe("shop-api· ABC-2");
    await click(field);
    await click('[data-value="checkout"]');
    expect(blocked()).toBe(false);
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "section", id: "checkout" }, repos: ["shop-web", "shop-api"], tickets: ["ABC-2"] }]);
  } finally { rpc.mockRestore(); }
});

domTest("None keeps the workspace out of the section that matches its repos", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, alsoAsked, asked, openCreate, rpc } = await withSections([{ ...checkout, repos: ["shop-web"] }]);
  try {
    await render(<CreateWorkspaceDialog />);
    expect(text('[data-testid="section-note"]')).toBe("otherwise it goes to Checkout, which matches this repo");
    await click(field);
    // The menu marks where the workspace goes.
    expect(document.querySelector('[data-value="checkout"]')?.getAttribute("aria-selected")).toBe("true");
    await click('[data-value="none"]');
    expect(text('[data-testid="section-note"]')).toBe("it goes to Workspaces, though Checkout matches this repo");
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    // Left to the daemon, it goes where the row says.
    await act(async () => openCreate());
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "none" } }, { section_choice: undefined }]);
    expect(alsoAsked()).toEqual([]);
  } finally { rpc.mockRestore(); }
});

domTest("while the default repos load, the row claims nothing: neither where the workspace goes nor that repos do not fit", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, rpc, useApp } = await withSections([{ ...checkout, repos: ["shop-web"] }, analytics]);
  const cached = deferred<ReposListResult>();
  const answer = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (method, params) => (method === "repos.cached" ? cached.promise : answer(method, params)));
  try {
    useApp.setState({ repos: null });
    await render(<CreateWorkspaceDialog />);
    expect(text(field)).toBe("Choose a section");
    expect(text('[data-testid="section-note"]')).toBeNull();
    await click(field);
    await click('[data-value="analytics"]');
    expect(text(field)).toBe("analytics");
    expect(text('[data-testid="section-problem"]')).toBeNull();
    expect(blocked()).toBe(true);
    await act(async () => cached.resolve({ repos: [repo("shop-web", true), repo("analytics")] }));
    await until(() => blocked() === false);
    expect(chips()).toEqual(["analytics"]);
    await click('[aria-label="Clear the section"]');
    expect(chips()).toEqual(["shop-web"]);
    expect(text('[data-testid="section-note"]')).toBe("otherwise it goes to Checkout, which matches this repo");
  } finally { rpc.mockRestore(); }
});

domTest("the Section row works from the keyboard, and Escape closes its menu or its field, not the dialog", import.meta.path, async ({ render, click, fill, until }) => {
  const { CreateWorkspaceDialog, rpc } = await withSections([later, checkout]);
  const focused = () => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.getAttribute("role");
  const openMenu = async () => {
    await press("ArrowDown");
    await until(() => focused() === "listbox");
  };
  try {
    await render(<CreateWorkspaceDialog />);
    document.querySelector<HTMLElement>(field)?.focus();
    await openMenu();
    await press("Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(focused()).toBe("section-button");
    await openMenu();
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter");
    expect(text(field)).toBe("Checkout");
    expect(focused()).toBe("section-button");

    await openMenu();
    await press("ArrowDown");
    await press("Enter");
    expect(focused()).toBe("section-name");
    // Leaving the section takes its repos back; cancelling the new one finds it again.
    expect(chips()).toEqual(["shop-web"]);
    await fill('[data-testid="section-name"]', "Payments");
    await press("Escape");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(text(field)).toBe("Checkout");
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    expect(focused()).toBe("section-button");

    await openMenu();
    await press("End");
    await press("Enter");
    await fill('[data-testid="section-name"]', "Payments");
    // Taken: the button that gets the focus would be clicked by the same key.
    expect(await press("Enter")).toBe(true);
    expect(text(field)).toBe("Payments");
    expect(focused()).toBe("section-button");
    // Asked again, the field holds the name to correct.
    await click(field);
    await click('[data-value="new"]');
    expect(document.querySelector<HTMLInputElement>('[data-testid="section-name"]')?.value).toBe("Payments");
    // With the focus elsewhere, Escape is the dialog's again.
    await act(async () => document.querySelector<HTMLElement>('[data-testid="first-prompt"]')?.focus());
    await press("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally { rpc.mockRestore(); }
});

domTest("⌘↵ in the open section menu picks its row and creates nothing; pressed again, it creates there", import.meta.path, async ({ render, until }) => {
  const { CreateWorkspaceDialog, asked, rpc } = await withSections([later, checkout]);
  try {
    await render(<CreateWorkspaceDialog />);
    document.querySelector<HTMLElement>(field)?.focus();
    await press("ArrowDown");
    await until(() => document.activeElement?.getAttribute("role") === "listbox");
    await press("End");
    await press("ArrowUp");
    await press("Enter", true);
    expect(asked("workspace.create")).toEqual([]);
    expect(text(field)).toBe("Checkout");
    await press("Enter", true);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "section", id: "checkout" }, repos: ["shop-web", "shop-api"] }]);
  } finally { rpc.mockRestore(); }
});

domTest("⌘↵ in the open model picker picks its row and creates nothing; pressed again, it creates with that model", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc, useApp } = await withSections([]);
  const favorite = (model: string) => ({ agent: "claude" as const, model, fast: false });
  try {
    useApp.setState({ loadout: [favorite("sonnet"), favorite("haiku")] });
    await render(<CreateWorkspaceDialog />);
    const picker = '[data-testid="model-picker"]';
    expect(text(picker)).toContain("sonnet");
    await click(picker);
    await until(() => !!document.activeElement?.closest("[data-popover]"));
    await press("ArrowDown");
    await press("Enter", true);
    expect(asked("workspace.create")).toEqual([]);
    expect(text(picker)).toContain("haiku");
    await act(async () => document.querySelector<HTMLElement>('[data-testid="first-prompt"]')?.focus());
    await press("Enter", true);
    await until(() => document.querySelector('[role="dialog"]') === null);
    expect(asked("workspace.create")).toMatchObject([{ agent: "claude", model: "haiku" }]);
  } finally { rpc.mockRestore(); }
});

domTest("cancelling a new section's name gives the repos back, except one removed by hand", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, rpc } = await withSections([checkout]);
  const choose = async (value: string) => {
    await click(field);
    await click(`[data-value="${value}"]`);
  };
  const row = () => ({ section: text(field), repos: chips(), fix: text('[data-testid="section-fix"]') });
  try {
    await render(<CreateWorkspaceDialog />);
    await choose("checkout");
    await click('[aria-label="Remove shop-api"]');
    const before = { section: "Checkout", repos: ["shop-web"], fix: "add shop-api" };
    expect(row()).toEqual(before);
    await choose("new");
    await click('[data-testid="section-cancel"]');
    expect(row()).toEqual(before);

    // Changed while the name was typed: they join those of now.
    await choose("new");
    await click('[data-testid="add-repo"]');
    await until(() => !!document.querySelector('[data-repo="analytics"]'));
    await click('[data-repo="analytics"]');
    await click('[data-testid="section-cancel"]');
    expect(row()).toEqual({ section: "Checkout", repos: ["shop-web", "analytics"], fix: "add shop-api and remove analytics" });
  } finally { rpc.mockRestore(); }
});

domTest("a section renamed from another window stays chosen; deleted, the form says so and the daemon files the workspace", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc, useApp } = await withSections([later, checkout]);
  try {
    await render(<CreateWorkspaceDialog />);
    await click(field);
    await click('[data-value="checkout"]');
    await act(async () => useApp.setState({ sections: [later, { ...checkout, name: "Checkout 2" }] }));
    expect(text(field)).toBe("Checkout 2");
    expect(text('[data-testid="section-repos"]')).toBe("shop-api comes from Checkout 2");
    await act(async () => useApp.setState({ sections: [later] }));
    expect(text(field)).toBe("Choose a section");
    expect(text('[data-testid="section-note"]')).toBe("Checkout was deleted: choose another, or it goes to Workspaces");
    // Nothing else changes under the user's hands.
    expect(chips()).toEqual(["shop-web", "shop-api"]);
    expect(text('[data-testid="section-repos"]')).toBeNull();
    await click(field);
    expect(document.querySelector('[data-value="none"]')?.getAttribute("aria-selected")).toBe("true");
    await press("Escape");
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    // The daemon files it as if nothing had been chosen, as the note says.
    expect(asked("workspace.create")).toMatchObject([{ section_choice: { kind: "section", id: "checkout" }, repos: ["shop-web", "shop-api"] }]);
  } finally { rpc.mockRestore(); }
});

domTest("a creation that failed comes back with its section and the repos it had brought", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, rpc, useApp } = await withSections([later, checkout]);
  try {
    await render(<CreateWorkspaceDialog />);
    await click(field);
    await click('[data-value="checkout"]');
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    const draft = useApp.getState().creations.new;
    await act(async () => useApp.setState({ createRetry: { draft, error: "setup failed" }, createOpen: true }));
    expect(text(field)).toBe("Checkout");
    expect(text('[data-testid="section-repos"]')).toBe("shop-api comes from Checkout");
    await click(field);
    await click('[data-value="later"]');
    expect(chips()).toEqual(["shop-web"]);
    await click(submit);
    expect(asked("workspace.create").at(-1)).toMatchObject({ section_choice: { kind: "section", id: "later" }, repos: ["shop-web"] });
  } finally { rpc.mockRestore(); }
});

domTest("a creation that failed comes back with the default repos that gave way, ready to return", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, rpc, useApp } = await withSections([analytics]);
  try {
    await render(<CreateWorkspaceDialog />);
    await click(field);
    await click('[data-value="analytics"]');
    await click(submit);
    await until(() => document.querySelector('[role="dialog"]') === null);
    const draft = useApp.getState().creations.new;
    await act(async () => useApp.setState({ createRetry: { draft, error: "setup failed" }, createOpen: true }));
    expect(text(field)).toBe("analytics");
    expect(chips()).toEqual(["analytics"]);
    await click('[aria-label="Clear the section"]');
    expect(chips()).toEqual(["shop-web"]);
  } finally { rpc.mockRestore(); }
});

domTest("an exploration and a design go in a section too; a child workspace follows its parent and has no such row", import.meta.path, async ({ render, click, until }) => {
  const { CreateWorkspaceDialog, asked, openCreate, rpc, useApp } = await withSections([later]);
  try {
    await render(<CreateWorkspaceDialog />);
    for (const kind of ["explore", "design"]) {
      await act(async () => openCreate());
      await click(`[data-testid="kind-${kind}"]`);
      await click(field);
      await click('[data-value="later"]');
      await click(submit);
      await until(() => document.querySelector('[role="dialog"]') === null);
      expect(asked("workspace.create").at(-1)).toMatchObject({ section_choice: { kind: "section", id: "later" }, explore: true });
    }
    await act(async () => {
      useApp.setState({ workspaces: { ws: workspace } });
      openCreate(true, false, "ws");
    });
    expect(document.querySelector('[data-testid="add-repo"]')).not.toBeNull();
    expect(document.querySelector(field)).toBeNull();
  } finally { rpc.mockRestore(); }
});
