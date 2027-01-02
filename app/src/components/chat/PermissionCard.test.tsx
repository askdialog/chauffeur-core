import { expect } from "bun:test";
import type { RequestResponse } from "@chauffeur/protocol";
import { act } from "react";
import { emptyChatView, reduceChat } from "@/lib/chat";
import { domTest } from "@/test/dom";

domTest("the card says how far Always allow goes, and offers none that would keep nothing", import.meta.path, async ({ render }) => {
  const { RequestCard, WorkspacePathContext } = await import("./ChatItems");
  const answers: RequestResponse[] = [];
  const show = async (command: string, more: object, resolved?: string[]) => {
    const events = [
      { type: "permission_request", request_id: "r", tool_name: "Bash", input: { command }, title: null, ...more },
      ...(resolved ? [{ type: "request_resolved", request_id: "r", outcome: "allowed", rules: resolved }] : []),
    ];
    const view = events.reduce((before, event, index) => reduceChat(before, { seq: index + 1, ts: "2026-12-31T10:00:00Z", event: { scope: "chat", workspace_id: "w", chat_id: "c", event } } as never), emptyChatView);
    await render(
      <WorkspacePathContext.Provider value="/ws/foo">
        <RequestCard item={view.items[0] as never} readOnly={false} respond={async (_, response) => void answers.push(response)} />
      </WorkspacePathContext.Provider>,
    );
    return document.querySelector(`[data-testid="request-${resolved ? "always" : "offers"}"]`)?.textContent ?? null;
  };
  const always = () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Always allow");

  const push = { rule: "Bash(git push:*)", reach: "commands", of: "git push", kept_in: "workspace" };
  const ssh = { rule: "Read(//etc/ssh/**)", reach: "folder", of: "/etc/ssh" };
  // Claude Code writes the first to the workspace's settings: its other chats have it too.
  expect(await show("git push origin HEAD", { always: [push, ssh] })).toBe(
    "Always allow holds in this workspace for every command that starts with git push; in this chat for reading anything in /etc/ssh",
  );
  await act(async () => always()?.click());
  expect(answers).toEqual([{ type: "allow", always: true }]);
  expect(await show("git push", { always: [push] }, [push.rule])).toBe("Not asked again in this workspace: Bash(git push:*)");
  expect(await show("git push", { always: [push] }, ["Bash"])).toBe("Not asked again in this chat: Bash");
  expect(await show("git push", { always: [push, ssh] }, [push.rule, ssh.rule])).toBe("Not asked again in this workspace: Bash(git push:*); in this chat: Read(//etc/ssh/**)");
  // A connected tool, kept by another name than the one its calls go by.
  const create = { rule: "mcp__chauffeur-linear__create_issue", reach: "tool", of: "create_issue (linear)", kept_in: "everywhere" };
  const linear = { tool_name: "mcp__linear__create_issue", input: {}, always: [create] };
  expect(await show("", linear)).toBe("Always allow holds in every workspace for every use of create_issue (linear)");
  expect(await show("", linear, [create.rule])).toBe("Not asked again in every workspace: create_issue (linear)");
  const logs = { rule: "Bash(rm *.log)", reach: "pattern", of: "rm *.log" };
  expect(await show("rm *.log", { always: [logs, { ...logs, rule: "Write", reach: "tool", of: "Write" }] })).toBe(
    "Always allow holds in this chat for every command like rm *.log, every use of Write",
  );
  // Of a chain, Claude suggests each command's.
  const touch = (of: string) => ({ rule: `Bash(${of})`, reach: "command", of });
  expect(await show("touch a && touch b", { always: [touch("touch a"), touch("touch b")] })).toBe("Always allow holds in this chat for the command touch a, the command touch b");
  // Its summary shows the first line only: the others are said to come with it.
  expect(await show("\ngit status\ngit push\n", { always: [touch("git status\ngit push")] })).toBe("Always allow holds in this chat for this very command, all 2 lines");
  expect(document.body.textContent).toContain("git status +1 line");
  // Codex keeps the command in its folder.
  const make = { rule: "Bash(make) in /ws/foo", reach: "command", of: "make", folder: "/ws/foo" };
  expect(await show("make", { always: [make] })).toBe("Always allow holds in this chat for this very command in the workspace folder");
  expect(await show("make", { always: [{ ...make, folder: "/ws/foo/app/(shop)" }] })).toBe("Always allow holds in this chat for this very command in app/(shop)");
  // An agent that does not say keeps the button as it was.
  expect(await show("ls", {})).toBeNull();
  expect(always()).toBeDefined();
  expect(await show("rm -rf build", { always: [] })).toBeNull();
  expect(always()).toBeUndefined();
});
