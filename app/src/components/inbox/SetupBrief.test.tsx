import { expect, spyOn } from "bun:test";
import type { FailedSetup, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { SetupItem } from "@/lib/inbox";
import { domTest } from "@/test/dom";

const setup: FailedSetup = {
  process_id: "s1",
  repo: "shop-api",
  command: "uv sync --frozen",
  exit_code: 2,
  started_at: "2026-12-28T09:59:46Z",
  ended_at: "2026-12-28T10:00:00Z",
  tail: ["Using CPython 3.12.7", "error: The requested interpreter is too old"],
  retrying: false,
};
const last = { id: "w", slug: "w", title: "Order export", state: "ready", activity: "idle", worktrees: [] } as unknown as WorkspaceInfo;
const item = (more: Partial<SetupItem> = {}): SetupItem => ({ kind: "setup", key: "setup:shop-api:1", at: setup.ended_at, setup, last, workspaces: 1, ...more });

async function show(render: (node: React.ReactNode) => Promise<void>, given = item()) {
  const { client, useApp } = await import("@/state/app");
  const { SetupBrief } = await import("./SetupBrief");
  const asked: [string, unknown][] = [];
  spyOn(client, "call").mockImplementation((async (method: string, params: unknown) => {
    asked.push([method, params]);
    return method === "chat.create" ? { id: "new", workspace_id: "w", status: "idle", closed: false } : {};
  }) as never);
  useApp.setState({ workspaces: { w: last }, page: "inbox", tab: {}, selectedChat: {} });
  await render(<SetupBrief item={given} />);
  const button = (text: string) => [...document.querySelectorAll("button")].find((one) => one.textContent!.trim() === text)!;
  return { useApp, asked, button, tap: (text: string) => act(async () => button(text).click()), text: () => document.querySelector('[data-testid="setup-brief"]')!.textContent! };
}

domTest("a setup that failed says the command, how it ended and its last lines", import.meta.path, async ({ render }) => {
  const c = await show(render);
  expect(c.text()).toContain("Order export · shop-api · ");
  expect(c.text()).toContain("uv sync --frozen stopped after 14 s, with exit code 2. Tests and run commands may not work until it passes.");
  expect(c.text()).toContain("Last 2 linesUsing CPython 3.12.7\nerror: The requested interpreter is too old");
  expect(c.text()).not.toContain("workspaces");
});

domTest("one that failed in many workspaces is about the last, and says so", import.meta.path, async ({ render }) => {
  const c = await show(render, item({ workspaces: 46 }));
  expect(c.text()).toContain("It failed in 46 workspaces: this is the last one.");
});

domTest("the agent is asked to fix it in a chat of that workspace, the user staying in the Inbox", import.meta.path, async ({ render }) => {
  const c = await show(render);
  await c.tap("Ask the agent to fix it");
  const [send] = c.asked.filter(([method]) => method === "chat.send").map(([, params]) => params as { chat: string; text: string });
  expect(send!.chat).toBe("new");
  expect(send!.text).toStartWith("The setup of shop-api fails in this workspace: `uv sync --frozen` stopped after 14 s, with exit code 2.");
  expect(c.useApp.getState()).toMatchObject({ page: "inbox", selectedChat: { w: "new" } });
});

domTest("Try again runs that setup, and says so while it does; marked as seen, it is said no more", import.meta.path, async ({ render }) => {
  const c = await show(render);
  await c.tap("Try again");
  expect(c.asked).toEqual([["process.setup", { workspace: "w", process: "s1" }]]);
  await c.tap("mark it as seen");
  expect(c.asked.at(-1)).toEqual(["setup.seen", { repo: "shop-api", command: "uv sync --frozen", exit_code: 2 }]);
  const { SetupBrief } = await import("./SetupBrief");
  await render(<SetupBrief item={item({ setup: { ...setup, retrying: true } })} />);
  expect(c.button("Running again…").disabled).toBe(true);
  expect(c.button("Ask the agent to fix it").disabled).toBe(true);
});
