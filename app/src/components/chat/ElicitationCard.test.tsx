import { expect } from "bun:test";
import type { RuleKeptIn } from "@chauffeur/protocol";
import { emptyChatView, reduceChat } from "@/lib/chat";
import { domTest } from "@/test/dom";

domTest("a confirmation allowed always says where that holds: in its chat, or everywhere for a tool Chauffeur connected", import.meta.path, async ({ render }) => {
  const { ElicitationCard } = await import("./ElicitationCard");
  const told = async (server: string, rule: string, kept_in?: RuleKeptIn) => {
    const events = [
      { type: "mcp_elicitation", request_id: "r", server_name: server, message: "Allow it?", schema: { type: "object", properties: {} }, url: null, error: null, rule, ...(kept_in ? { kept_in } : {}) },
      { type: "request_resolved", request_id: "r", outcome: "allowed", rules: [rule] },
    ];
    const view = events.reduce((before, event, index) => reduceChat(before, { seq: index + 1, ts: "2027-01-02T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } } as never), emptyChatView);
    await render(<ElicitationCard item={view.items[0] as never} readOnly={false} respond={async () => {}} />);
    return document.querySelector('[data-testid="request-always"]')?.textContent;
  };
  expect(await told("notes", "notes: Allow it?")).toBe("Not asked again in this chat: notes: Allow it?");
  // The question, and not the words it is kept in.
  expect(await told("chauffeur-linear", "connection:linear:create_issue", "everywhere")).toBe("Not asked again in every workspace: chauffeur-linear: Allow it?");
});
