import { expect } from "bun:test";
import type { ChatInfo, RequestResponse } from "@chauffeur/protocol";
import { act } from "react";
import { emptyChatView, reduceChat } from "@/lib/chat";
import { domTest } from "@/test/dom";
import { runCommand } from "@/test/liveSession";

const file = import.meta.path;
const COMMAND = "npm run dev -- --port $CHAUFFEUR_PORT";

/** The card of a proposed command, and what the user answered to it. */
async function setup(render: (node: React.ReactNode) => Promise<void>, { name = undefined as string | undefined, movedTo = null as string | null } = {}) {
  const { RequestCard, ChatIdContext, WorkspaceIdContext } = await import("./ChatItems");
  const { ChatHostContext, NO_HOST } = await import("./chatHost");
  const answers: RequestResponse[] = [];
  const at = (event: object, seq: number) => ({ seq, ts: "2026-12-28T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } }) as never;
  const input = { repo: "shop-web", command: COMMAND, ...(name ? { name } : {}) };
  let view = reduceChat(emptyChatView, at({ type: "permission_request", request_id: "r", tool_name: "mcp__chauffeur__propose_run_command", input, title: "Run shop-web with this command?" }, 1));
  const host = { ...NO_HOST, chats: { c: { id: "c", agent: "claude" } as ChatInfo }, movedTo: () => movedTo, runCommands: () => [runCommand("dev"), runCommand("admin")] };
  const show = () =>
    render(
      <ChatHostContext.Provider value={host}>
        <WorkspaceIdContext.Provider value="w">
          <ChatIdContext.Provider value="c">
            <RequestCard item={view.items[0] as never} readOnly={false} respond={async (_, response) => void answers.push(response)} />
          </ChatIdContext.Provider>
        </WorkspaceIdContext.Provider>
      </ChatHostContext.Provider>,
    );
  await show();
  return {
    answers,
    show,
    card: () => document.querySelector("[data-request-state]")!,
    button: (text: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === text),
    press: (key: string) =>
      act(async () => void document.querySelector('[data-testid="run-command-edit"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))),
    resolve: async (event: object) => {
      view = reduceChat(view, at({ type: "request_resolved", request_id: "r", ...event }, 2));
      await show();
    },
  };
}
const tap = (button: Element | undefined) => act(async () => (button as HTMLButtonElement).click());

domTest("shows the exact command and nothing to regret: kept for the user, unless they say for the team", file, async ({ render }) => {
  const c = await setup(render);
  expect(c.card().textContent).toContain("Claude proposes a run command");
  expect(c.card().textContent).toContain("Run shop-web with this command?");
  expect(document.querySelector('[data-testid="run-command"]')!.textContent).toBe(COMMAND);
  expect(c.card().textContent).toContain("for every workspace with shop-web.");
  await tap(c.button("The team"));
  expect(c.button("The team")!.getAttribute("aria-pressed")).toBe("true");
  expect(c.card().textContent).toContain("In .chauffeur/settings.toml on this branch, so in your next PR.");
  await tap(c.button("Save and run"));
  expect(c.answers).toEqual([{ type: "allow", always: false, run_command: { command: COMMAND, keep: "team" } }]);
  await c.resolve({ outcome: "allowed", run_command: { command: COMMAND, keep: "team" } });
  expect(c.card().textContent).toBe(`Run shop-web with this command?approved${COMMAND}`);
});

domTest("Edit changes it, Enter keeps it as changed, Escape as proposed", file, async ({ render, fill }) => {
  const c = await setup(render);
  await tap(c.button("Edit"));
  await fill('[data-testid="run-command-edit"]', "npm start");
  await c.press("Escape");
  expect(document.querySelector('[data-testid="run-command"]')!.textContent).toBe(COMMAND);
  await tap(c.button("Edit"));
  await fill('[data-testid="run-command-edit"]', "  ");
  expect(c.button("Save and run")!.disabled).toBe(true);
  await c.press("Enter");
  expect(c.answers).toEqual([]);
  await fill('[data-testid="run-command-edit"]', "npm start");
  await c.press("Enter");
  expect(c.answers).toEqual([{ type: "allow", always: false, run_command: { command: "npm start", keep: "me" } }]);
  await c.resolve({ outcome: "allowed", run_command: { command: "npm start", keep: "me" } });
  expect(c.card().textContent).toContain("approvednpm start");
});

domTest("what the user changed stays while the card is away, whatever answers it", file, async ({ render, fill }) => {
  const c = await setup(render);
  await tap(c.button("The team"));
  await tap(c.button("Edit"));
  await fill('[data-testid="run-command-edit"]', "npm start");
  await render(null);
  await c.show();
  expect(document.querySelector('[data-testid="run-command"]')!.textContent).toBe("npm start");
  expect(c.button("The team")!.getAttribute("aria-pressed")).toBe("true");
  await tap(c.button("Save and run"));
  expect(c.answers).toEqual([{ type: "allow", always: false, run_command: { command: "npm start", keep: "team" } }]);
  // Refused, it is what the agent proposed that is told.
  await c.resolve({ outcome: "denied" });
  expect(document.querySelector('[data-testid="run-command"]')!.textContent).toBe(COMMAND);
});

domTest("Not now refuses it", file, async ({ render }) => {
  const c = await setup(render);
  await tap(c.button("Not now"));
  expect(c.answers).toEqual([{ type: "deny", message: null }]);
  await c.resolve({ outcome: "denied" });
  expect(c.card().textContent).toContain("not now");
  expect(c.button("Save and run")).toBeUndefined();
});

domTest("says which command it takes the place of, and the machine it is kept on", file, async ({ render }) => {
  const c = await setup(render, { name: "admin", movedTo: "gpu-box" });
  expect(c.card().textContent).toContain("Named admin, in place of npm run admin");
  expect(c.card().textContent).toContain("On gpu-box, for every workspace with shop-web.");
});
