import { describe, expect, test } from "bun:test";
import type { OpenRequest } from "@chauffeur/protocol";
import { attentionText, chatAttention, notificationAttention, onlySessionRequests, RUN_ENDS } from "./attention";

describe("chatAttention", () => {
  test("a finished, failed or blocked turn needs attention", () => {
    expect(chatAttention("working", "idle")).toBe("finished");
    expect(chatAttention("starting", "error")).toBe("failed");
    expect(chatAttention("working", "needs_input")).toBe("needs_input");
    expect(chatAttention("needs_input", "idle")).toBe("finished");
  });

  test("other changes do not", () => {
    expect(chatAttention("idle", "working")).toBeNull();
    expect(chatAttention("idle", "idle")).toBeNull();
    expect(chatAttention("idle", "closed")).toBeNull();
    expect(chatAttention("working", "closed")).toBeNull();
    expect(chatAttention(undefined, "idle")).toBeNull();
  });

  test("an unknown chat falls back on the workspace's activity", () => {
    expect(chatAttention(undefined, "idle", "working")).toBe("finished");
    expect(chatAttention(undefined, "idle", "idle")).toBeNull();
    expect(chatAttention(undefined, "needs_input", "working")).toBe("needs_input");
  });

  test("routine decisions gate desktop alerts and their sound while input requests keep theirs", () => {
    expect(notificationAttention("finished", "silent")).toBeNull();
    expect(notificationAttention("failed", "silent")).toBeNull();
    expect(notificationAttention("finished", "failed")).toBe("failed");
    expect(notificationAttention(null, "finished")).toBe("finished");
    expect(notificationAttention("needs_input", "silent")).toBe("needs_input");
    expect(notificationAttention("finished")).toBe("finished");
  });

  test("a run that ended without its work done, or without a word, is told apart; one blocked needs the user", () => {
    expect((["finished", "partial", "undeclared", "blocked"] as const).map((told) => notificationAttention("finished", told))).toEqual(["finished", "finished", "finished", "needs_input"]);
    expect([RUN_ENDS.finished, RUN_ENDS.partial, RUN_ENDS.undeclared]).toEqual(["Done", "Partly done", "Result not declared"]);
  });

  test("texts", () => {
    expect(attentionText("needs_input", "Claude")).toBe("Claude needs your input");
    expect(attentionText("finished", "Codex")).toBe("Codex finished");
    // Its turn ended, a subagent or a command goes on.
    expect(attentionText("finished", "Claude", 1)).toBe("Claude is still working in the background");
    expect(attentionText("needs_input", "Claude", 1)).toBe("Claude needs your input");
    expect(attentionText("failed", "Claude", 1)).toBe("Claude stopped with an error");
  });
});

test("a chat waiting on session logins only is told apart from one asking a permission", () => {
  const session: OpenRequest = { chat_id: "c", request: { type: "session_request", request_id: "s", session: "aws", label: "AWS", remote_login: false } };
  const permission: OpenRequest = {
    chat_id: "c",
    request: { type: "permission_request", request_id: "p", tool_name: "Bash", input: {}, title: null },
  };
  expect(onlySessionRequests([session], "c")).toBe(true);
  expect(onlySessionRequests([session, permission], "c")).toBe(false);
  expect(onlySessionRequests([{ ...session, chat_id: "other" }], "c")).toBe(false);
  expect(onlySessionRequests([], "c")).toBe(false);
});
