import { expect, spyOn } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest, pressTab } from "@/test/dom";
import { liveSession, processOf, runCommand } from "@/test/liveSession";

const file = import.meta.path;
const worktree = (repo: string) => ({ id: repo, repo, path: `/w/${repo}`, branch: "b", base_commit: null, base_branch: "main", origin: "workspace", group: null, removed: false });
const workspaceOf = (...repos: string[]) => ({ id: "w", slug: "w", title: "Faster images", state: "ready", activity: "idle", explore: false, port_base: 41300, port_count: 10, worktrees: repos.map(worktree) }) as unknown as WorkspaceInfo;

/** The header's Run button, over a daemon that takes what is asked of it. */
async function setup(render: (node: React.ReactNode) => Promise<void>, { repos = ["shop-web"], commands = [runCommand("dev")], answers = {} as Record<string, unknown> } = {}) {
  const { client, useApp } = await import("@/state/app");
  const { RunButton } = await import("./RunButton");
  const asked: [string, unknown][] = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    asked.push([method, params]);
    return answers[method] ?? { sessions: [], id: "x" };
  }) as never);
  // As a browser does, and this DOM does not: nothing hidden takes the focus.
  const { focus } = HTMLElement.prototype;
  spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
    if (!this.closest('[style*="hidden"]')) focus.call(this);
  });
  const workspace = workspaceOf(...repos);
  useApp.setState({ workspaces: { w: workspace }, terminalRequest: {}, tab: {} });
  const live = liveSession();
  await render(<RunButton workspace={workspace} session={live.session} />);
  await live.list(commands);
  const one = (selector: string) => document.querySelector<HTMLElement>(selector);
  return {
    ...live,
    useApp,
    asked: (method: string) => asked.filter(([name]) => name === method).map(([, params]) => params),
    main: () => one('[data-testid="run-main"]')!.textContent,
    panel: () => one('[data-testid="run-panel"]'),
    row: (name: string) => one(`[data-run="${name}"]`)!,
    button: (text: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((button) => button.textContent?.includes(text))!,
    press: async (key: string) => act(async () => void document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))),
  };
}
const tap = (element: Element, detail = 1) => act(async () => void element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail })));

domTest("a click runs the repo's command; it starts, then is the address to open, with Stop", file, async ({ render, click }) => {
  const c = await setup(render);
  const open = spyOn(window, "open").mockReturnValue(null);
  expect(c.main()).toBe("Run");
  await click('[data-testid="run-main"]');
  expect(c.asked("process.run")).toEqual([{ workspace: "w", repo: "shop-web", name: "dev", command: "npm run dev" }]);
  await c.list([runCommand("dev")], processOf("dev"));
  expect(c.main()).toBe("Starting…");
  expect(open).not.toHaveBeenCalled();
  await c.list([runCommand("dev")], processOf("dev", { port_offset: 1 }));
  expect(c.main()).toBe("localhost:41301 Open ");
  // In a header short of room, the address and its arrow say it alone.
  expect([...document.querySelectorAll('[data-testid="run-main"] span')].find((part) => part.textContent === "Open")?.className).toBe("@max-[760px]:hidden");
  expect(document.querySelector("[role=status]")!.textContent).toBe("dev: localhost:41301");
  await click('[data-testid="run-main"]');
  expect(open.mock.calls[0]![0]).toBe("http://localhost:41301");
  await click('[aria-label="Stop dev"]');
  expect(c.asked("process.stop")).toEqual([{ process: "dev" }]);
  await c.list([runCommand("dev")], processOf("dev", { running: false, exit_code: 143, stopped: true }));
  expect(c.main()).toBe("Run");
});

domTest("the second press of a double click is for what the button was", file, async ({ render }) => {
  const c = await setup(render);
  const main = document.querySelector('[data-testid="run-main"]')!;
  await tap(main);
  await c.list([runCommand("dev")], processOf("dev"));
  await tap(main, 2);
  expect(c.useApp.getState().tab.w).toBeUndefined();
  await tap(main);
  expect(c.useApp.getState().tab.w).toBe("terminal");
});

domTest("a program that stops says its last line, and its output is a click away until it is run again", file, async ({ render, click }) => {
  const c = await setup(render);
  await c.list([runCommand("dev")], processOf("dev", { running: false, exit_code: 1, tail: ["> dev", "Error: port 5173 is in use"] }));
  expect(c.main()).toBe("StoppedError: port 5173 is in use");
  await click('[data-testid="run-main"]');
  expect(c.useApp.getState()).toMatchObject({ tab: { w: "terminal" }, terminalRequest: { w: { output: "dev" } } });
  expect(c.asked("process.run")).toEqual([]);
  await click('[aria-label="Run dev again"]');
  expect(c.asked("process.run")).toHaveLength(1);
});

domTest("several commands are in the menu, each with what it is at; the last one used is the button's", file, async ({ render, click }) => {
  const commands = [runCommand("dev"), runCommand("admin"), runCommand("worker")];
  const c = await setup(render, { commands });
  await c.list(commands, processOf("dev", { port_offset: 0 }));
  await click('[data-testid="run-menu"]');
  expect(["dev", "admin", "worker"].map((name) => c.row(name).textContent)).toEqual(["devlocalhost:41300 Open Stop", "adminNot running Run", "workerNot running Run"]);
  await tap(c.button("Run", c.row("admin")));
  expect(c.asked("process.run")).toEqual([{ workspace: "w", repo: "shop-web", name: "admin", command: "npm run admin" }]);
  const stopped = { running: false, exit_code: 0, stopped: true };
  await c.list(commands, processOf("dev", stopped), processOf("worker", stopped), { ...processOf("admin", stopped), id: "z" });
  await click('[data-testid="run-main"]');
  expect(c.asked("process.run").at(-1)).toMatchObject({ name: "admin" });
});

domTest("nothing configured, the agent is asked to find how, in a chat of its own, and nothing runs", file, async ({ render, click }) => {
  const chat = { id: "new", workspace_id: "w", status: "idle", closed: false };
  const c = await setup(render, { commands: [], answers: { "chat.create": chat } });
  await click('[data-testid="run-main"]');
  expect(c.panel()!.textContent).toContain("See this workspace's version of shop-web running, in your browser.");
  expect(document.activeElement!.textContent).toBe(" Let the agent find how to run it");
  await click('[data-testid="run-ask-agent"]');
  expect(c.asked("chat.create")).toMatchObject([{ workspace: "w" }]);
  expect(c.asked("chat.send")).toEqual([{ chat: "new", text: "Find how to run shop-web, and propose the command. Do not start anything.", mode: "queue" }]);
  expect(c.asked("process.run")).toEqual([]);
  expect(c.panel() === null).toBe(true);
  expect(c.useApp.getState()).toMatchObject({ tab: { w: "chat" }, selectedChat: { w: "new" } });
});

domTest("the user writes the command, for the repo of their choice: it is kept for them, and runs", file, async ({ render, click, fill }) => {
  const saved = runCommand("dev", { repo: "shop-api", keep: "me" });
  const c = await setup(render, { repos: ["shop-web", "shop-api"], answers: { "process.save_command": saved } });
  await click('[data-testid="run-menu"]');
  await click('[data-testid="run-add"]');
  // The first repo that nothing runs yet.
  expect(document.querySelector('[aria-label="Repo it runs"]')!.textContent).toBe("shop-api");
  expect(document.activeElement!.getAttribute("data-testid")).toBe("run-command-field");
  expect(c.button("Save and run").disabled).toBe(true);
  await fill('[data-testid="run-command-field"]', "uv run api --port $CHAUFFEUR_PORT");
  await tap(c.button("Save and run"));
  expect(c.asked("process.save_command")).toEqual([{ workspace: "w", repo: "shop-api", name: undefined, command: "uv run api --port $CHAUFFEUR_PORT", keep: "me" }]);
  expect(c.asked("process.run")).toEqual([{ workspace: "w", repo: "shop-api", name: "dev", command: saved.command }]);
  expect(c.panel() === null).toBe(true);
});

domTest("a command is changed under its name; the team's one is said to stay", file, async ({ render, click, fill }) => {
  const c = await setup(render, { answers: { "process.save_command": runCommand("dev", { keep: "me" }) } });
  await click('[data-testid="run-menu"]');
  await click('[aria-label="Change what dev runs"]');
  expect(document.querySelector<HTMLInputElement>('[data-testid="run-command-field"]')!.value).toBe("npm run dev");
  expect(c.panel()!.textContent).toContain("in place of the team's");
  await fill('[data-testid="run-command-field"]', "npm run dev -- --host");
  await tap(c.button("Save and run"));
  expect(c.asked("process.save_command")).toMatchObject([{ name: "dev", command: "npm run dev -- --host" }]);
});

domTest("a command that became another one since is not run: the user is told, and it is read again", file, async ({ render, click }) => {
  const c = await setup(render);
  const { client } = await import("@/state/app");
  const { useToasts } = await import("@/state/toasts");
  spyOn(client, "call").mockImplementation((async (method: string) => {
    if (method === "process.run") throw new Error("dev of shop-web now runs `rm -rf dist`: read it before you run it");
    return { sessions: [] };
  }) as never);
  await click('[data-testid="run-main"]');
  expect(useToasts.getState().toasts.at(-1)?.message).toBe("Could not run dev: dev of shop-web now runs `rm -rf dist`: read it before you run it");
  expect(c.session.readProcesses).toHaveBeenCalled();
});

domTest("a command of several lines is changed line by line; Enter keeps it", file, async ({ render, click, fill }) => {
  const command = "cd web\nnpm run dev";
  const c = await setup(render, { commands: [runCommand("dev", { command })], answers: { "process.save_command": runCommand("dev") } });
  await click('[data-testid="run-menu"]');
  await click('[aria-label="Change what dev runs"]');
  const field = document.querySelector<HTMLTextAreaElement>('[data-testid="run-command-field"]')!;
  expect([field.value, document.activeElement === field]).toEqual([command, true]);
  await fill('[data-testid="run-command-field"]', `${command} -- --host`);
  const enter = (shiftKey: boolean) => act(async () => void field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true })));
  await enter(true);
  expect(c.asked("process.save_command")).toEqual([]);
  await enter(false);
  expect(c.asked("process.save_command")).toMatchObject([{ name: "dev", command: `${command} -- --host` }]);
});

domTest("the logins are there with no command known too", file, async ({ render, click, until }) => {
  const session = { name: "aws", label: "AWS staging", repo: "shop-web", state: "expired", expires_at: null, checked_at: null, logging_in: false, remote_login: false };
  const c = await setup(render, { commands: [], answers: { "session.list": { sessions: [session] } } });
  await click('[data-testid="run-main"]');
  await until(() => !!document.querySelector('[data-testid="run-connection"]'));
  expect(c.panel()!.textContent).toEndWith("Write the command myselfAWS staging: signed outLog in");
});

domTest("the menu says how the logins hold, and logs in", file, async ({ render, click, until }) => {
  const session = { name: "aws", label: "AWS staging", repo: "shop-web", state: "expired", expires_at: null, checked_at: null, logging_in: false, remote_login: false };
  const c = await setup(render, { answers: { "session.list": { sessions: [session, { ...session, name: "gcp", label: "GCP", state: "holds" }] }, "session.login": { url: null, output: "" } } });
  await click('[data-testid="run-menu"]');
  await until(() => !!document.querySelector('[data-testid="run-connection"]'));
  expect([...document.querySelectorAll('[data-testid="run-connection"]')].map((row) => row.textContent)).toEqual(["AWS staging: signed outLog in", "GCP: signed in"]);
  await tap(c.button("Log in"));
  expect(c.asked("session.login")).toEqual([{ workspace: "w", name: "aws", remote: false }]);
});

domTest("the keyboard stays in the menu, and goes back to its button on Escape", file, async ({ render, click }) => {
  const c = await setup(render);
  await click('[data-testid="run-menu"]');
  const controls = [...c.panel()!.querySelectorAll("button")];
  const at = () => controls.indexOf(document.activeElement as HTMLButtonElement);
  // On what the menu is for, rather than on the first thing in it.
  expect(document.activeElement!.textContent).toBe(" Run");
  await act(async () => controls.at(-1)!.focus());
  await pressTab();
  expect(at()).toBe(0);
  await pressTab(true);
  expect(at()).toBe(controls.length - 1);
  await c.press("Escape");
  expect(c.panel() === null).toBe(true);
  expect(document.activeElement!.getAttribute("data-testid")).toBe("run-menu");
});

domTest("a command stopped by the keyboard leaves it on Run, for its Stop is gone", file, async ({ render }) => {
  const stopped = processOf("dev", { running: false, exit_code: 143, stopped: true });
  const c = await setup(render, { answers: { "process.stop": stopped } });
  await c.list([runCommand("dev")], processOf("dev", { port_offset: 0 }));
  const stop = document.querySelector<HTMLElement>('[aria-label="Stop dev"]')!;
  await act(async () => stop.focus());
  // What Enter does to a button.
  await tap(stop, 0);
  await c.list([runCommand("dev")], stopped);
  expect(c.main()).toBe("Run");
  expect(document.activeElement!.getAttribute("data-testid")).toBe("run-main");
});
