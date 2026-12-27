import { expect } from "bun:test";
import type { AgentKind } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

domTest("Send now on a queued message says what becomes of the agent's work", import.meta.path, async ({ render }) => {
  const { QueuePanel } = await import("./QueuePanel");
  const queue = [{ id: "q1", text: "and this", attachments: [], created_at: "2026-12-27T10:00:00Z" }];
  const title = async (agent: AgentKind, working: boolean) => {
    await render(<QueuePanel chatId="c1" agent={agent} queue={queue} working={working} />);
    return document.querySelector('[data-testid="queue"] button[title^="Send now"]')?.getAttribute("title");
  };
  expect(await title("claude", true)).toContain("goes on in the background");
  expect(await title("vibe", true)).toContain("Interrupt the agent so that it reads this now");
  expect(await title("codex", true)).toBe("Send now (steers the running turn)");
  expect(await title("claude", false)).toBe("Send now");
});
