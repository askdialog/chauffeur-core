import { expect, spyOn } from "bun:test";
import type { CodeFolder } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";
import { firstRunDaemon, GITHUB, NO_GITHUB, readyOf, usageOf } from "@/test/firstRunDaemon";
import { repo, repoPage } from "@/test/repos";

const steps = async () => (await import("./FirstRun")).FirstRun;
const GO = '[data-testid="first-run-go"]';
const go = () => document.querySelector<HTMLButtonElement>(GO)!;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const agent = (name: string) => document.querySelector<HTMLElement>(`[data-agent="${name}"]`)!;
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent?.trim() === label);
const press = (label: string, within?: ParentNode) => act(async () => { button(label, within)!.click(); });
const code = (id: string) => document.querySelector<HTMLElement>(`[data-code="${id}"]`);
const checked = () => [...document.querySelectorAll('[data-code][aria-checked="true"]')].map((one) => one.getAttribute("data-code"));
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const folder = (name: string, days: number, repo: string | null = null): CodeFolder => ({ path: `/Users/me/code/${name}`, name, repo, worked_at: daysAgo(days) });
const FOLDERS = [folder("web", 1, "acme/web"), folder("api", 3, "acme/api"), folder("prototype", 60)];

domTest("the agent already signed in here is the one to go on with, until another that is takes its place", import.meta.path, async ({ render, click, until }) => {
  const { asked, daemon } = await firstRunDaemon({ usage: [readyOf("claude"), readyOf("codex", "plus"), usageOf("vibe", { account: "unknown", not_installed: "no vibe" })] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !go().disabled);
  expect(agent("claude").textContent).toContain("Max plan");
  expect(agent("claude").textContent).toContain("Ready");
  expect(agent("vibe").textContent).toContain("Not installed on");
  expect(go().textContent).toBe("Continue with Claude");
  // ↵ is enough: the button has the keyboard.
  expect(document.activeElement).toBe(go());
  await press("Use this one", agent("codex"));
  expect(go().textContent).toBe("Continue with Codex");
  await click(GO);
  await until(() => daemon.state.step === "code");
  expect(asked("settings.set")).toEqual([{ chat_default: { agent: "codex", model: "astra", effort: "high", fast: false } }]);
});

domTest("nothing is written for Claude, which every chat starts on already", import.meta.path, async ({ render, click, until }) => {
  const { asked, daemon } = await firstRunDaemon();
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !go().disabled);
  await click(GO);
  await until(() => daemon.state.step === "code");
  expect(asked("settings.set")).toEqual([]);
});

domTest("signing in happens in the browser, and the step goes on by itself", import.meta.path, async ({ render, until }) => {
  const { daemon, opened, back } = await firstRunDaemon({ usage: [usageOf("claude"), usageOf("codex"), usageOf("vibe")] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => agent("claude")?.dataset.state === "signed_out");
  expect(go().disabled).toBe(true);
  expect(go().textContent).toBe("Sign in to an agent first");
  await press("Sign in", agent("claude"));
  await until(() => opened().length === 1);
  expect(opened()).toEqual(["https://sign-in.test/claude"]);
  expect(agent("claude").textContent).toContain("Finish in your browser");
  daemon.usage = [readyOf("claude"), usageOf("codex"), usageOf("vibe")];
  await back();
  await until(() => !go().disabled);
  expect(go().textContent).toBe("Continue with Claude");
});

domTest("a sign-in that expired takes the place of its agent's line, and the others stay usable", import.meta.path, async ({ render, until }) => {
  const { asked } = await firstRunDaemon({ usage: [usageOf("claude", { expired: true, account_error: "401 the token was refused" }), readyOf("codex"), usageOf("vibe")] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("agent-expired"));
  expect(byId("agent-expired")!.textContent).toContain("Claude asks you to sign in again");
  // What was answered is folded, not the message.
  expect(byId("agent-expired")!.querySelector("details")!.textContent).toContain("401 the token was refused");
  expect(go().textContent).toBe("Continue with Codex");
  await press("Use another agent");
  expect(byId("agent-expired")).toBeNull();
  await press("Sign in", agent("claude"));
  expect(asked("agent.login")).toEqual([{ agent: "claude" }]);
});

domTest("the code of this computer is offered before GitHub is connected, and stays chosen once it is", import.meta.path, async ({ render, click, until }) => {
  const { daemon, asked, back } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, found: { folders: FOLDERS, conversations: 0 } });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => checked().length > 0);
  expect(checked()).toEqual(["acme/web", "acme/api"]);
  expect(code("/users/me/code/prototype")!.textContent).toContain("~/code/prototype, not on GitHub");
  await act(async () => code("acme/api")!.click());
  await act(async () => code("/users/me/code/prototype")!.click());
  expect(go().textContent).toBe("Continue with 2 repos");

  daemon.github = { ...NO_GITHUB, connecting: { phase: "waiting", completed: 0, total: 0, code: "1A2B-3C4D", url: "https://github.test/device", error: null } };
  await click('[data-testid="connect-github"]');
  await until(() => !!byId("github-code"));
  expect(byId("github-code")!.textContent).toBe("1A2B-3C4D");
  daemon.github = GITHUB;
  daemon.page = repoPage([{ ...repo("web"), pushed_at: daysAgo(0) }, repo("api"), repo("help")]);
  await back();
  await until(() => !!code("acme/help"));
  expect(code("acme/web")!.textContent).toContain("acme, also on this");
  expect(code("acme/help")!.textContent).not.toContain("also on this");
  expect(checked()).toEqual(["acme/web", "/users/me/code/prototype"]);
  await click(GO);
  await until(() => daemon.state.step === "start");
  expect(asked("first_run.repos")).toEqual([{ repos: [{ repo: "acme/web", path: "/Users/me/code/web" }, { path: "/Users/me/code/prototype" }] }]);
});

domTest("the search narrows both lists, and takes a link or a folder", import.meta.path, async ({ render, click, fill, until }) => {
  const { asked } = await firstRunDaemon({
    state: { phase: "steps", step: "code", phone_paired: false }, github: GITHUB, page: repoPage([repo("web"), repo("help")]), found: { folders: [folder("prototype", 60)], conversations: 0 }, folder: folder("site", 20),
  });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!code("acme/help") && !!code("/users/me/code/prototype"));
  expect(go().textContent).toBe("Choose at least one repo");
  await fill('[data-testid="code-search"]', "HELP");
  expect(document.querySelectorAll("[data-code]")).toHaveLength(1);
  const enter = () => act(async () => void document.querySelector('[data-testid="code-search"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await enter();
  expect(checked()).toEqual(["acme/help"]);
  await act(async () => code("acme/help")!.click());
  await fill('[data-testid="code-search"]', "https://github.com/friend/tool");
  await click('[data-testid="code-offer"]');
  expect(checked()).toEqual(["friend/tool"]);
  await fill('[data-testid="code-search"]', "~/code/site");
  await click('[data-testid="code-offer"]');
  await until(() => checked().length === 2);
  expect(asked("first_run.folder")).toEqual([{ path: "~/code/site" }]);
  await click('[data-testid="choose-folder"]');
  expect(asked("first_run.folder")).toHaveLength(2);
  expect(checked()).toEqual(["friend/tool", "/users/me/code/site"]);
});

domTest("an address that is no repo's is said so, and never sent to GitHub: it may hold a password", import.meta.path, async ({ render, fill, until }) => {
  const later = globalThis.setTimeout;
  // What waits for the user to stop typing goes at once.
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => (ms === 250 ? (queueMicrotask(run), 0) : later(run, ms))) as typeof setTimeout);
  const { sent, asked } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, github: GITHUB, page: repoPage([repo("web")], "more") });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!code("acme/web"));
  await fill('[data-testid="code-search"]', "help");
  await until(() => asked("repos.page").some(({ query }) => query === "help"));
  await fill('[data-testid="code-search"]', "https://me:s3cret@git.example.com/acme/help");
  expect(JSON.stringify(sent)).not.toContain("s3cret");
  expect(document.body.textContent).toContain("Not the link of a GitHub repo");
  await fill('[data-testid="code-search"]', "https://me:s3cret@github.com/acme/help");
  expect(byId("code-offer")!.textContent).toContain("Use acme/help");
  expect(JSON.stringify(sent)).not.toContain("s3cret");
});

domTest("without a folder window here, the folder's path is asked for in its place", import.meta.path, async ({ render, click, fill, until }) => {
  const { asked } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, github: { ...GITHUB, organizations: [] }, noWindow: true, folder: folder("site", 20) });
  const Steps = await steps();
  await render(<Steps />);
  // Nothing on the account, so no search either.
  await until(() => !!byId("no-repos"));
  expect(byId("code-search")).toBeNull();
  await click('[data-testid="choose-folder"]');
  await until(() => !!byId("code-search"));
  expect(document.activeElement).toBe(byId("code-search"));
  await fill('[data-testid="code-search"]', "~/code/site");
  await click('[data-testid="code-offer"]');
  await until(() => checked().length === 1);
  expect(asked("first_run.folder")).toEqual([{}, { path: "~/code/site" }]);
});

domTest("the code checked and the folders named wait with their step, and are there again on the way back", import.meta.path, async ({ render, click, until }) => {
  const { daemon } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, found: { folders: FOLDERS, conversations: 0 }, folder: folder("site", 20) });
  const { CodeStep } = await import("./CodeStep");
  await render(<CodeStep />);
  await until(() => checked().length > 0);
  await act(async () => code("acme/api")!.click());
  await click('[data-testid="choose-folder"]');
  await until(() => checked().includes("/users/me/code/site"));
  await render(<></>);
  await render(<CodeStep />);
  await until(() => checked().length > 0);
  expect(checked().toSorted()).toEqual(["/users/me/code/site", "acme/web"]);
  await click(GO);
  await until(() => daemon.state.step === "start");
  await render(<></>);
  await render(<CodeStep />);
  await until(() => checked().length > 0);
  expect(checked().toSorted()).toEqual(["/users/me/code/site", "acme/web"]);
});

domTest("a step taken in another window is followed when this one comes to the front", import.meta.path, async ({ render, until }) => {
  const { daemon, asked, back } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, found: { folders: FOLDERS, conversations: 0 } });
  const { useFollowFirstRun } = await import("@/state/firstRun");
  const Steps = await steps();
  const Window = () => { useFollowFirstRun(); return <Steps />; };
  await render(<Window />);
  await until(() => checked().length > 0);
  const { client } = await import("@/state/app");
  await client.call("first_run.repos", { repos: [{ repo: "acme/web", path: FOLDERS[0]!.path }] });
  await back();
  await until(() => !!byId("first-message"));
  expect((byId("first-message") as HTMLTextAreaElement).value).toContain("How does web work?");
  daemon.state = { ...daemon.state, phase: "later" };
  await back();
  const { useFirstRun } = await import("@/state/firstRun");
  await until(() => useFirstRun.getState().state?.phase === "later");
  // Once over, it stays so.
  daemon.state = { ...daemon.state, phase: "over" };
  await back();
  await until(() => useFirstRun.getState().state?.phase === "over");
  const before = asked("first_run.get").length;
  await back();
  expect(asked("first_run.get")).toHaveLength(before);
});

domTest("what the user wrote for the last step waits with it, until it starts", import.meta.path, async ({ render, click, fill, until }) => {
  const { daemon, asked } = await firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false } }, { repos: [repo("web", true), repo("api", true)] });
  const Steps = await steps();
  const { StartStep } = await import("./StartStep");
  await render(<Steps />);
  await until(() => !!document.querySelector('[data-start="change"]'));
  await click('[data-start="change"]');
  await fill('[data-testid="first-message"]', "Say hello on the home page");
  await click('button[title="Repo"]');
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((one) => one.textContent?.includes("api"))!.click());
  const message = () => byId("first-message") as HTMLTextAreaElement;
  const chosen = () => document.querySelector('[data-start][aria-checked="true"]')!.getAttribute("data-start");

  // Put off, then taken up again.
  await render(<></>);
  await render(<StartStep />);
  expect([chosen(), message().value]).toEqual(["change", "Say hello on the home page"]);
  expect(document.querySelector('button[title="Repo"]')!.textContent).toContain("api");
  // The app closed meanwhile: it is on the disk.
  const { Drafts, drafts } = await import("@/lib/drafts");
  drafts.flush();
  expect(Object.values((new Drafts(localStorage) as unknown as { texts: Record<string, string> }).texts).join()).toContain("Say hello on the home page");

  await click(GO);
  await until(() => asked("workspace.create").length === 1);
  expect(asked("workspace.create")[0]).toMatchObject({ repos: ["api"], prompt: "Say hello on the home page" });
  const { loadFirstRun, useDraft } = await import("@/state/firstRun");
  daemon.state = { ...daemon.state, phase: "tips" };
  await act(() => loadFirstRun());
  expect(chosen()).toBe("ask");
  expect(message().value).toContain("How does web work?");
  // Past work was the choice, and there is none any more.
  await act(async () => useDraft.setState({ start: "pick_up" }));
  expect(chosen()).toBe("ask");
});

domTest("an organization that blocks Chauffeur is said where its repos would be, and asked again after GitHub", import.meta.path, async ({ render, until }) => {
  const { daemon, asked, opened, back } = await firstRunDaemon({
    state: { phase: "steps", step: "code", phone_paired: false }, github: GITHUB,
    page: { ...repoPage([{ ...repo("notes"), full_name: "tester/notes", owner: "tester" }]), blocked: [{ organization: "acme", sso: false, detail: "OAuth App access restrictions" }] },
  });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("organization-blocked"));
  expect(asked("repos.page")[0]).toMatchObject({ blocked: true });
  expect(byId("organization-blocked")!.textContent).toContain("acme has to let Chauffeur in first");
  expect(code("tester/notes")).not.toBeNull();
  await press("Ask on GitHub");
  expect(opened()[0]).toContain("github.com/settings/connections/applications/");
  daemon.page = repoPage([repo("web")]);
  await back();
  await until(() => !byId("organization-blocked"));
  expect(code("acme/web")).not.toBeNull();
});

domTest("going on without an organization that blocks Chauffeur leaves the other repos", import.meta.path, async ({ render, until }) => {
  await firstRunDaemon({
    state: { phase: "steps", step: "code", phone_paired: false }, github: GITHUB,
    page: { ...repoPage([repo("notes")]), blocked: [{ organization: null, sso: true, detail: "SAML enforcement" }] },
  });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("organization-blocked"));
  expect(byId("organization-blocked")!.textContent).toContain("uses single sign-on");
  await press("Continue without it");
  expect(byId("organization-blocked")).toBeNull();
  expect(code("acme/notes")).not.toBeNull();
});

domTest("an account without a repo leads to another account or to a folder", import.meta.path, async ({ render, until }) => {
  const { asked } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, github: { ...GITHUB, organizations: [] }, folder: folder("site", 20) });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("no-repos"));
  expect(byId("no-repos")!.textContent).toContain("No repo on the account tester");
  await press("Change account");
  expect(asked("github.connect")).toHaveLength(1);
  await press("Choose a folder");
  await until(() => checked().length === 1);
  expect(go().textContent).toBe("Continue with 1 repo");
});

domTest("GitHub not answering is said in plain words, its answer folded", import.meta.path, async ({ render, until }) => {
  const { daemon } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, github: GITHUB, page: { ...repoPage([]), github_error: "gh api graphql failed: timeout" }, found: { folders: FOLDERS, conversations: 0 } });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("forge-silent"));
  expect(byId("forge-silent")!.querySelector("details")!.textContent).toContain("gh api graphql failed");
  // What is here can be chosen all the same.
  expect(go().textContent).toBe("Continue with 2 repos");
  daemon.page = repoPage([repo("help")]);
  await press("Try again");
  await until(() => !!code("acme/help"));
});

domTest("without git, installing it is the one thing to do there, and the step goes on once it is", import.meta.path, async ({ render, until }) => {
  const { daemon, asked, back } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, github: { ...NO_GITHUB, git: false }, found: { folders: FOLDERS, conversations: 0 } });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!byId("git-missing") && checked().length > 0);
  expect(go().disabled).toBe(true);
  expect(go().textContent).toBe("Install git first");
  expect(document.body.textContent).not.toContain("everything works");
  // The folders are there to choose meanwhile.
  await act(async () => code("acme/api")!.click());
  await press("Install git");
  expect(asked("git.install")).toHaveLength(1);
  expect(byId("git-missing")!.textContent).toContain("In Apple's window, click Install");
  daemon.github = NO_GITHUB;
  await back();
  await until(() => !byId("git-missing"));
  expect(byId("connect-github-card")).not.toBeNull();
  expect(go().textContent).toBe("Continue with 1 repo");
});

domTest("a question starts a read-only exploration, a change a workspace, with the message as written", import.meta.path, async ({ render, click, fill, until }) => {
  const start = { state: { phase: "steps", step: "start", phone_paired: false } as const, found: { folders: FOLDERS, conversations: 0 } };
  const chosen = [{ ...repo("api", true), clone_path: FOLDERS[1]!.path }, { ...repo("web", true), clone_path: FOLDERS[0]!.path }];
  const { asked, useApp } = await firstRunDaemon(start, { repos: chosen });
  const Steps = await steps();
  await render(<Steps />);
  const message = () => document.querySelector<HTMLTextAreaElement>('[data-testid="first-message"]')!;
  await until(() => message()?.value.includes("How does web work?"));
  // No past work here: no third start.
  expect(document.querySelectorAll("[data-start]")).toHaveLength(2);
  await click('[data-start="change"]');
  expect(message().value).toContain("small thing to fix in web");
  await fill('[data-testid="first-message"]', "Say hello on the home page");
  await click('[data-start="ask"]');
  expect(message().value).toContain("How does web work?");
  await click(GO);
  await until(() => asked("workspace.create").length === 1);
  expect(asked("workspace.create")[0]).toMatchObject({ repos: ["web"], explore: true, background: true, prompt: expect.stringContaining("How does web work?") });
  expect(asked("workspace.create")[0]).not.toHaveProperty("permission_mode", expect.any(String));
  // What follows is the conversation; were its creation to fail, the form would come back filled in.
  expect(useApp.getState().selectedId).toBe("first");
  expect(useApp.getState().creations.first?.prompt).toContain("How does web work?");
});

domTest("the last step waits for the repos chosen, and sends back to choose some when there is none", import.meta.path, async ({ render, until }) => {
  const { daemon } = await firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false } }, { repos: null });
  const Steps = await steps();
  const { client } = await import("@/state/app");
  const answered = Promise.withResolvers<unknown>();
  const calls = spyOn(client, "call");
  const others = calls.getMockImplementation()!;
  calls.mockImplementation(((method: never, params: never) => (method === "repos.cached" ? answered.promise : others(method, params))) as never);
  await render(<Steps />);
  expect(document.body.textContent).not.toContain("Choose your code first");
  await act(async () => answered.resolve({ repos: [] }));
  await until(() => !!button("Choose my code"));
  await press("Choose my code");
  expect(daemon.state.step).toBe("code");
});

domTest("a change is asked with its own words, on a branch", import.meta.path, async ({ render, click, fill, until }) => {
  const { asked } = await firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false } }, { repos: [repo("web", true)] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!document.querySelector('[data-start="change"]'));
  await click('[data-start="change"]');
  await fill('[data-testid="first-message"]', "  Say hello  ");
  await click(GO);
  await until(() => asked("workspace.create").length === 1);
  expect(asked("workspace.create")[0]).toMatchObject({ repos: ["web"], explore: false, permission_mode: "auto", prompt: "Say hello" });
});

domTest("past work is listed before anything moves, then brought in, on the last conversation", import.meta.path, async ({ render, click, until }) => {
  const session = (id: string, outcome: string, lands_in: string | null) => ({ id, title: `Talk ${id}`, folder: "/c", last_active: "", branches: [], outcome, reason: null, lands_in });
  const plan = {
    sessions: [session("1", "import", "fix-cart"), session("2", "import", "history of web")],
    workspaces: [{ name: "fix/cart", kind: "branch", branch: "fix/cart", repos: ["web"], parent: null, sessions: ["1"], changes_from: [], outcome: "import", reason: null, workspace: null }],
    histories: [{ repo: "web", base: "main", sessions: ["2"], workspace: null }], warnings: [],
  };
  const { daemon, asked, useApp, useFirstRun } = await firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false }, found: { folders: [], conversations: 2 }, plan: plan as never }, { repos: [repo("web", true)] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!document.querySelector('[data-start="pick_up"]'));
  expect(document.querySelector('[data-start="pick_up"]')!.textContent).toContain("2 conversations found here");
  await click('[data-start="pick_up"]');
  await click('[data-testid="pick-up-list"]');
  await until(() => !!byId("pick-up-rows"));
  expect(byId("pick-up-rows")!.textContent).toContain("Talk 1web · fix/cart");
  expect(asked("claudecode.import")).toEqual([{ all: false, dry_run: true, move_changes: false }]);
  const { promise, resolve } = Promise.withResolvers<unknown>();
  daemon.plan = promise as never;
  await click('[data-testid="bring-in"]');
  expect(asked("claudecode.import").at(-1)).toMatchObject({ dry_run: false });
  // A first workspace came, which ends the steps: not while the others still come.
  daemon.state = { ...daemon.state, phase: "tips" };
  const { loadFirstRun } = await import("@/state/firstRun");
  await act(async () => {
    useApp.setState({ workspaces: { w1: { id: "w1", slug: "fix-cart" } as never } });
    await loadFirstRun();
  });
  expect(useFirstRun.getState().state?.phase).toBe("steps");
  expect(byId("pick-up-rows")).not.toBeNull();
  await act(async () => resolve({ ...plan, sessions: [session("1", "imported", "fix-cart"), session("2", "imported", "history-of-web")] }));
  await until(() => !byId("pick-up-rows"));
  expect(useFirstRun.getState().state?.phase).toBe("tips");
  expect(useApp.getState().selectedId).toBe("w1");
});

domTest("past work that could not come is said, and leaves the steps where they were", import.meta.path, async ({ render, click, until }) => {
  const { daemon, asked, useFirstRun } = await firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false }, found: { folders: [], conversations: 1 }, plan: { sessions: [], workspaces: [], histories: [{ repo: "web", base: "main", sessions: [], workspace: null }], warnings: [] } as never }, { repos: [repo("web", true)] });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => !!document.querySelector('[data-start="pick_up"]'));
  await click('[data-start="pick_up"]');
  await click('[data-testid="pick-up-list"]');
  await until(() => !!byId("pick-up-rows"));
  daemon.plan = Promise.reject(new Error("the disk is full")) as never;
  await click('[data-testid="bring-in"]');
  await until(() => !byId("pick-up-rows"));
  expect(asked("claudecode.import")).toHaveLength(2);
  const { useToasts } = await import("@/state/toasts");
  expect(useToasts.getState().toasts.map(({ message }) => message)).toEqual(["Could not bring your past work in: the disk is full"]);
  expect(useFirstRun.getState().state?.phase).toBe("steps");
});

domTest("each step can wait, and is taken up where it was left from the sidebar", import.meta.path, async ({ render, click, until }) => {
  const { daemon } = await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false } });
  const Steps = await steps();
  const { FinishSetup } = await import("./FinishSetup");
  await render(<><Steps /><FinishSetup /></>);
  expect(byId("finish-setup")).toBeNull();
  await click('[data-testid="first-run-later"]');
  expect(daemon.state.phase).toBe("later");
  expect(byId("finish-setup")!.textContent).toContain("2 of 3");
  await click('[data-testid="finish-setup"]');
  expect(daemon.state).toMatchObject({ phase: "steps", step: "code" });
  await until(() => !byId("finish-setup"));
  // A step done is one click back.
  await press("Your agent");
  expect(daemon.state.step).toBe("agent");
});

domTest("a refused selection immediately follows the other window's repos", import.meta.path, async ({ render, until, click }) => {
  await firstRunDaemon({ state: { phase: "steps", step: "code", phone_paired: false }, found: { folders: FOLDERS, conversations: 0 } });
  const Steps = await steps();
  await render(<Steps />);
  await until(() => checked().length > 0);
  const { client } = await import("@/state/app");
  await client.call("first_run.repos", { repos: [{ repo: "acme/api", path: FOLDERS[1]!.path }] });
  await click(GO);
  expect((byId("first-message") as HTMLTextAreaElement | null)?.value).toContain("How does api work?");
});
