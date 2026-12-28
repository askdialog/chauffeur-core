import { expect, spyOn } from "bun:test";
import type { ProcessInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";
import { processOf } from "@/test/liveSession";

const ran = (id: string, repo: string, more: Partial<ProcessInfo>): ProcessInfo =>
  processOf(id, { kind: "setup", repo, name: `setup ${repo}`, command: "npm ci", running: false, exit_code: 0, started_at: "2026-12-28T10:00:01.000Z", ended_at: "2026-12-28T10:00:15.000Z", ...more });

domTest("the log has the scripts Chauffeur ran by itself at their time, their output folded, the one asked for open", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { WorkspaceLog } = await import("./WorkspaceLog");
  let receive = (_: object) => {};
  spyOn(client, "subscribe").mockImplementation(((_: unknown, onEvent: typeof receive) => ((receive = onEvent), { close: () => {} })) as never);
  const processes = [
    ran("api", "shop-api", { exit_code: 2, tail: ["Using CPython 3.12.7", "\x1b[31merror: too old\x1b[0m"] }),
    ran("web", "shop-web", { started_at: "2026-12-28T10:00:03.000Z", tail: ["added 41 packages"] }),
    processOf("dev"),
  ];
  spyOn(client, "call").mockImplementation((async (method: string) => (method === "process.list" ? { processes, commands: [], scripts: [] } : { terminals: [] })) as never);
  await render(<WorkspaceLog workspace={{ id: "w", state: "ready" } as WorkspaceInfo} unfold="api" onClose={() => {}} />);
  expect(document.body.textContent).toContain("Loading…");
  const said = (ts: string, message: string, seq: number) => receive({ seq, ts, event: { scope: "workspace", workspace_id: "w", event: { type: "progress", message } } });
  await act(async () => {
    said("2026-12-28T10:00:00.000Z", "worktrees added", 1);
    said("2026-12-28T10:00:02.000Z", "ready", 2);
    receive({ seq: null, ts: "", event: { scope: "workspace", workspace_id: "w", event: { type: "replayed" } } });
  });
  await until(() => !!document.querySelector('[data-script="web"]'));
  const lines = [...document.querySelector('[data-testid="workspace-log"]')!.children].map((line) => line.textContent!.replace(/\d+:\d+:\d+\s?[AP]?M?/, ""));
  // A run command is read in Terminal while it runs.
  expect(lines).toEqual(["worktrees added", "setup shop-api failed after 14 s, with exit code 2 Run again$ npm ciUsing CPython 3.12.7error: too old", "ready", "setup shop-web passed in 12 s Run again"]);
  await click('[data-script="web"] button');
  expect(document.querySelector('[data-script="web"]')!.textContent).toContain("added 41 packages");
});

domTest("from the log, a script that runs is stopped, and a repo's last setup run again, though it passed", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { WorkspaceLog } = await import("./WorkspaceLog");
  let receive = (_: object) => {};
  spyOn(client, "subscribe").mockImplementation(((_: unknown, onEvent: typeof receive) => ((receive = onEvent), { close: () => {} })) as never);
  const slow = { running: true, exit_code: null, ended_at: undefined };
  const processes = [ran("older", "shop-web", {}), ran("web", "shop-web", {}), ran("api", "shop-api", slow), ran("clean", "shop-api", { ...slow, kind: "archive", name: "archive shop-api" }), processOf("dev", { running: false, stopped: true, tail: ["listening"] })];
  const asked: [string, unknown][] = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    asked.push([method, params]);
    return method === "process.list" ? { processes, commands: [], scripts: [] } : method === "process.stop" ? { ...processes[2], running: false, stopped: true } : method === "process.setup" ? ran("again", "shop-web", slow) : { terminals: [] };
  }) as never);
  const workspace = { id: "w", state: "ready" } as WorkspaceInfo;
  await render(<WorkspaceLog workspace={workspace} onClose={() => {}} />);
  await act(async () => receive({ seq: null, ts: "", event: { scope: "workspace", workspace_id: "w", event: { type: "replayed" } } }));
  await until(() => !!document.querySelector('[data-script="web"]'));
  const does = (id: string) => [...document.querySelectorAll<HTMLButtonElement>(`[data-script="${id}"] button`)].slice(1).map((button) => button.textContent!.trim());
  expect(Object.fromEntries(["older", "web", "api", "clean", "dev"].map((id) => [id, does(id)]))).toEqual({ older: [], web: ["Run again"], api: ["Stop"], clean: ["Stop"], dev: [] });
  const press = (id: string) => act(async () => document.querySelectorAll<HTMLButtonElement>(`[data-script="${id}"] button`)[1]!.click());
  await press("api");
  await press("web");
  expect(asked.filter(([method]) => method === "process.stop" || method === "process.setup")).toEqual([
    ["process.stop", { process: "api" }],
    ["process.setup", { workspace: "w", process: "web" }],
  ]);
  expect(document.querySelector('[data-script="api"]')!.textContent).toContain("was stopped");
  expect(document.querySelector('[data-script="again"]')!.textContent).toContain("runs…");
  // Archived, nothing runs in it.
  await render(<WorkspaceLog workspace={{ ...workspace, state: "archived" }} onClose={() => {}} />);
  expect(does("api")).toEqual([]);
});
