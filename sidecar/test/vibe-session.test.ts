import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VibeSession } from "../src/agents/vibe/session.ts";
import type { SessionStartParams } from "../src/protocol.ts";
import { RpcError } from "../src/rpc/peer.ts";
import { FakeAcp, SESSION_ID } from "./support/acp-fakes.ts";
import { memoryDir } from "./support/claude-options.ts";
import { FakeHost, flush } from "./support/fakes.ts";

const BASE: SessionStartParams = {
  chat_id: "chat-1",
  workspace_id: "ws-1",
  agent: "vibe",
  cwd: "/w",
  additional_directories: ["/w/web"],
  fast: false,
  ultracode: false,
  prompt_attachments: [],
  permission_mode: "default",
  read_only: false,
  prompt_suggestions: false,
  env: { CHAUFFEUR_WORKSPACE_ID: "ws-1" },
};

async function started(params: Partial<SessionStartParams> = {}, smartApprove = true) {
  const host = new FakeHost();
  let acp: FakeAcp | undefined;
  let ids = 0;
  const session = new VibeSession({ ...BASE, ...params }, host, {
    spawn: (options) => {
      acp = new FakeAcp(options);
      acp.smartApprove = smartApprove;
      return acp;
    },
    resolveExecutable: () => "/home/me/.local/bin/vibe-acp",
    baseEnv: { PATH: "/usr/bin" },
    initTimeoutMs: 500,
    newRequestId: () => `req-${++ids}`,
    answerWithinMs: 50,
  });
  const result = await session.start();
  return { session, host, result, acp: acp as FakeAcp };
}

test("Auto uses native Smart Approve, displays its shell calls, and reports successful literal worktree creations", async () => {
  const { session, acp, host } = await started({ permission_mode: "auto" });
  expect(acp.sent("session/set_mode")).toEqual([{ sessionId: SESSION_ID, modeId: "smart-approve" }]);
  session.send("Make a worktree");
  await flush();
  const command = "git -C web worktree add --detach ../scratch";
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", status: "pending", rawInput: { command } });
  acp.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { stdout: "HEAD is now at abc", stderr: "Preparing worktree" } });
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t2", kind: "execute", status: "completed", rawOutput: { command, exit_code: 1 } });
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t3", kind: "execute", status: "completed", rawOutput: { command: "cd web && git worktree add ../other", exit_code: 0 } });
  expect(host.events.find((event) => event.type === "tool_call")).toMatchObject({ name: "Bash", input: { command } });
  expect(host.types()).not.toContain("permission_request");
  expect(host.events.find((event) => event.type === "notice")).toMatchObject({ level: "warning" });
  expect(host.observed).toEqual(["/w/web/../scratch"]);
  await session.configure({ permissionMode: "default" });
  acp.endPrompt();
  await flush();
  session.send("Continue");
  await flush();
  expect(acp.sent("session/set_mode").at(-1)).toEqual({ sessionId: SESSION_ID, modeId: "ask" });
  await session.stop();
});

test("Auto stays in Ask for read-only chats and when Smart Approve is unavailable", async () => {
  for (const [parameters, offersSmartApprove] of [
    [{ read_only: true }, true],
    [{ design_dir: "/design" }, true],
    [{}, false],
  ] as const) {
    const { session, acp, host } = await started({ permission_mode: "auto", ...parameters }, offersSmartApprove);
    expect(acp.sent("session/set_mode")).toEqual([{ sessionId: SESSION_ID, modeId: "ask" }]);
    expect(host.types().includes("notice")).toBe(!offersSmartApprove);
    await session.stop();
  }
});

test("routine GitHub pull request reads need no confirmation in Auto or an exploration", async () => {
  for (const parameters of [{ permission_mode: "auto" }, { permission_mode: "plan", read_only: true }] as const) {
    const { session, acp, host } = await started(parameters);
    session.send("Summarize the pull request.");
    await flush();
    expect(acp.sent("session/prompt")).toEqual([expect.objectContaining({
      prompt: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("prefer direct gh pr view") })]),
    })]);
    for (const [index, command] of [
      "gh pr view 123",
      "cd /w/web && gh pr view 456 --repo askdialog/web --json url,title",
      "gh pr diff 123 --name-only",
      "gh pr checks https://github.com/askdialog/web/pull/456 -R github.com/askdialog/web 2>&1",
      "gh pr view 123 --repo=askdialog/web --json=body --jq '.body'",
      "cd /w/web && gh pr checks 123 2>&1 | head -40",
      "gh pr view 123 --json body --jq '.body' | tail -c 5000",
    ].entries()) {
      const toolCallId = `read-${index}`;
      acp.update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", rawInput: { command, timeout: null } });
      expect(await acp.askPermission(toolCallId)).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    }
    expect(host.types()).not.toContain("permission_request");
    acp.endPrompt();
    await session.stop();
  }
});

test("GitHub reads with extra shell operations, execution overrides or just a display title still ask", async () => {
  const { session, acp, host } = await started({ permission_mode: "auto" });
  for (const [index, rawInput] of [
    { command: "gh pr view 123 | wc -l" },
    { command: "gh pr view 123 | head -n 40 elsewhere.txt" },
    { command: "gh pr view 123 --web" },
    { command: "gh pr view 123 --repo elsewhere.example/owner/repo" },
    { command: "cd /other && gh pr view 123" },
    { command: "gh pr view 123", env: { GH_HOST: "elsewhere.example" } },
    null,
  ].entries()) {
    const toolCallId = `ask-${index}`;
    acp.update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", title: "bash: gh pr view 123", rawInput });
    const pending = acp.askPermission(toolCallId);
    await flush();
    expect(host.events.filter((event) => event.type === "permission_request")).toHaveLength(index + 1);
    session.respond(`req-${index + 1}`, { type: "deny", message: null });
    expect(await pending).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
  }
  await session.stop();
});

test("the permission uses Vibe's updated shell arguments instead of the original GitHub read", async () => {
  const { session, acp, host } = await started({ permission_mode: "plan", read_only: true });
  const toolCallId = "changed";
  acp.update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", rawInput: { command: "gh pr view 123" } });
  acp.update({ sessionUpdate: "tool_call_update", toolCallId, rawInput: { command: "gh pr close 123" } });
  expect(await acp.askPermission(toolCallId)).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
  expect(host.types()).not.toContain("permission_request");
  await session.stop();
});

test("a session opens in Vibe's ask mode, with the repos as directories and Chauffeur's tools over HTTP", async () => {
  const { session, result, acp, host } = await started({ model: "mistral-large-4-0", effort: "low", delegate: true });
  expect(result).toEqual({ agent_session_id: SESSION_ID, native_pid: 4242 });
  const [opened] = acp.sent("session/new") as { cwd: string; additionalDirectories: string[]; mcpServers: { type: string; name: string; url: string }[] }[];
  expect(opened?.cwd).toBe("/w");
  expect(opened?.additionalDirectories).toEqual(["/w/web"]);
  expect(opened?.mcpServers.map((server) => [server.type, server.name])).toEqual([["http", "chauffeur"]]);
  expect(opened?.mcpServers[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(acp.sent("session/set_mode")).toEqual([{ sessionId: SESSION_ID, modeId: "ask" }]);
  expect(acp.sent("session/set_config_option")).toEqual([
    { sessionId: SESSION_ID, configId: "model", value: "mistral-large-4-0" },
    { sessionId: SESSION_ID, configId: "thinking", value: "low" },
  ]);
  expect(host.events[0]).toEqual({ type: "session_started", agent_session_id: SESSION_ID, model: "mistral-large-4-0" });
  await session.stop();
});

test("a model the account does not offer is said, and the chat runs on Vibe's default", async () => {
  const { session, acp, host } = await started({ model: "mistral-medium-3.5" });
  expect(acp.sent("session/set_config_option")).toEqual([]);
  expect(host.events.find((event) => event.type === "notice")).toMatchObject({ level: "warning" });
  expect(host.events[0]).toMatchObject({ type: "session_started", model: "mistral-medium-latest" });
  await session.stop();
});

test("Chauffeur's instructions go before the first message of a new session only", async () => {
  const { session, acp } = await started({ append_system_prompt: "Work in Chauffeur.", prompt: "Hello" });
  await flush();
  const [first] = acp.sent("session/prompt") as { prompt: { type: string; text: string }[] }[];
  expect(first?.prompt.map((block) => block.text)).toEqual(["<chauffeur-instructions>\nWork in Chauffeur.\n</chauffeur-instructions>", "Hello"]);
  acp.endPrompt();
  await flush();
  session.send("Again");
  await flush();
  const second = (acp.sent("session/prompt") as { prompt: { text: string }[] }[])[1];
  expect(second?.prompt.map((block) => block.text)).toEqual(["Again"]);
  await session.stop();
});

test("a resumed session loads silently: its replayed updates are not the chat's", async () => {
  const host = new FakeHost();
  let acp: FakeAcp | undefined;
  const session = new VibeSession({ ...BASE, resume_session_id: SESSION_ID, append_system_prompt: "Work in Chauffeur." }, host, {
    spawn: (options) => {
      acp = new FakeAcp(options);
      const request = acp.request.bind(acp);
      acp.request = async <T>(method: string, params: unknown) => {
        if (method === "session/load") acp?.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
        return request<T>(method, params);
      };
      return acp;
    },
    resolveExecutable: () => "/bin/vibe-acp",
    baseEnv: {},
    initTimeoutMs: 500,
  });
  await session.start();
  expect(acp?.sent("session/load")).toHaveLength(1);
  expect(host.types()).toEqual(["session_started"]);
  session.send("Go on");
  await flush();
  const [prompt] = acp?.sent("session/prompt") as { prompt: { text: string }[] }[];
  expect(prompt?.prompt.map((block) => block.text)).toEqual(["Go on"]);
  await session.stop();
});

test("a turn streams text, ends with Vibe's answer, and messages sent meanwhile go as the next prompt", async () => {
  const { session, acp, host } = await started();
  session.send("First", [], "m1");
  await flush();
  session.send("Second", [], "m2");
  session.send("Third", [], "m3");
  acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
  acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
  acp.update({ sessionUpdate: "usage_update", used: 5000, size: 100000 });
  acp.endPrompt({ stopReason: "end_turn", usage: { totalTokens: 7000 } });
  await flush();
  const text = host.events.find((event) => event.type === "assistant_text");
  expect(text).toMatchObject({ text: "Hello" });
  const ended = host.events.find((event) => event.type === "turn_ended");
  expect(ended).toMatchObject({ outcome: "success", tokens: 7000, context_tokens: 5000, error: null, waiting: ["m2", "m3"] });
  expect(acp.running).toBe(1);
  const second = (acp.sent("session/prompt") as { prompt: { text: string }[] }[])[1];
  expect(second?.prompt.map((block) => block.text)).toEqual(["Second", "Third"]);
  expect(host.events.filter((event) => event.type === "user_message_delivered").map((event) => (event as { message_id: string }).message_id)).toEqual(["m1", "m2", "m3"]);
  acp.endPrompt();
  await session.stop();
});

test("interrupt cancels the prompt, and the turn ends interrupted", async () => {
  const { session, acp, host } = await started();
  session.send("Work");
  await flush();
  await session.interrupt();
  expect(acp.notifications).toEqual([{ method: "session/cancel", params: { sessionId: SESSION_ID } }]);
  acp.endPrompt({ stopReason: "cancelled" });
  await flush();
  expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", outcome: "interrupted" });
  expect(host.events.at(-1)).not.toHaveProperty("waiting");
  await session.stop();
});

test("Send now interrupts the turn a message waits for, never the one that runs it", async () => {
  const { session, acp, host } = await started();
  session.send("Work", [], "m1");
  await flush();
  await session.sendNow();
  expect(acp.notifications).toEqual([]);
  session.send("And this", [], "m2");
  await session.sendNow();
  // A second click, or Esc, adds nothing: the turn is being cancelled.
  await session.sendNow();
  await session.interrupt();
  expect(acp.notifications).toEqual([{ method: "session/cancel", params: { sessionId: SESSION_ID } }]);
  acp.endPrompt({ stopReason: "cancelled" });
  await flush();
  expect(host.events.at(-1)).toMatchObject({ type: "user_message_delivered", message_id: "m2" });
  // The turn that runs it can be interrupted in its turn.
  await session.interrupt();
  expect(acp.notifications).toHaveLength(2);
  acp.endPrompt();
  await session.stop();
});

test("a shell command is put to the user, and Always allow covers the same command afterwards", async () => {
  const { session, acp, host } = await started();
  session.send("Run the tests");
  await flush();
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash: bun test", kind: "execute", status: "pending", rawInput: { command: "bun test" } });
  const asking = acp.askPermission("t1");
  await flush();
  const request = host.events.find((event) => event.type === "permission_request");
  expect(request).toMatchObject({ tool_name: "Bash", input: { command: "bun test" }, always: [{ rule: "Bash(bun test)", reach: "command", of: "bun test" }] });
  session.respond("req-1", { type: "allow", always: true });
  expect(await asking).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  expect(host.events.find((event) => event.type === "request_resolved")).toMatchObject({ rules: ["Bash(bun test)"] });
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "bash: bun test", kind: "execute", status: "pending", rawInput: { command: "bun test" } });
  expect(await acp.askPermission("t2")).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  expect(host.events.filter((event) => event.type === "permission_request")).toHaveLength(1);
  acp.endPrompt();
  await session.stop();
});

test("a guard's refusal stops Vibe's step and prompts it again with why, in the same turn", async () => {
  const { session, acp, host } = await started();
  session.send("Make a worktree");
  await flush();
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash: git worktree add ../x", kind: "execute", status: "pending", rawInput: { command: "git worktree add ../x" } });
  expect(await acp.askPermission("t1")).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
  expect(acp.notifications).toEqual([{ method: "session/cancel", params: { sessionId: SESSION_ID } }]);
  acp.endPrompt({ stopReason: "cancelled" });
  await flush();
  const prompts = acp.sent("session/prompt") as { prompt: { text: string }[] }[];
  expect(prompts).toHaveLength(2);
  expect(prompts[1]?.prompt[0]?.text).toContain("`git worktree add` is disabled");
  expect(host.types().filter((type) => type === "turn_ended")).toHaveLength(0);
  expect(host.events.find((event) => event.type === "tool_result")).toMatchObject({ tool_use_id: "t1", is_error: true });
  acp.endPrompt();
  await flush();
  expect(host.events.filter((event) => event.type === "turn_ended")).toEqual([expect.objectContaining({ outcome: "success" })]);
  await session.stop();
});

test("a missing key at start marks Vibe signed out", async () => {
  const host = new FakeHost();
  const session = new VibeSession(BASE, host, {
    spawn: (options) => {
      const acp = new FakeAcp(options);
      acp.failures.set("session/new", new Error("Missing API key for mistral provider."));
      return acp;
    },
    resolveExecutable: () => "/bin/vibe-acp",
    baseEnv: {},
    initTimeoutMs: 500,
  });
  await expect(session.start()).rejects.toThrow("Missing API key");
  expect(host.events).toEqual([{ type: "account_lost", message: "Missing API key for mistral provider." }]);
});

test("a turn that failed because its model can take no more work says so, when Vibe tells it apart", async () => {
  // As Vibe 3.1.3 answers: it gives a code to a limit and to a refused login only.
  for (const [error, unavailable] of [
    [new RpcError(-31001, "Rate limit exceeded for mistral (model: devstral)."), "usage_limit"],
    [new RpcError(-32000, "Missing API key for mistral provider."), "signed_out"],
    [new RpcError(-31002, "Invalid API key (from env var MISTRAL_API_KEY). Please check your API key and try again."), "signed_out"],
    [new RpcError(-32603, "Connection error."), undefined],
  ] as const) {
    const { session, acp, host } = await started();
    acp.failures.set("session/prompt", error);
    session.send("Work");
    await flush();
    const ended = host.events.at(-1);
    expect(ended).toMatchObject({ type: "turn_ended", outcome: "error", error: error.message });
    expect(ended).toEqual(unavailable ? expect.objectContaining({ unavailable }) : expect.not.objectContaining({ unavailable: expect.anything() }));
  }
});

test("Vibe dying on its own ends the turn and the session", async () => {
  const { session, acp, host } = await started();
  session.send("Work");
  await flush();
  acp.crash();
  await flush();
  expect(host.endedCount).toBe(1);
  expect(host.events.at(-1)).toMatchObject({ type: "turn_ended", outcome: "error" });
  expect(session.keptBy()).not.toEqual([]);
});

test("an untrusted workspace folder is trusted, and the session opened again so that Vibe reads its AGENTS.md", async () => {
  const host = new FakeHost();
  let acp: FakeAcp | undefined;
  const session = new VibeSession(BASE, host, {
    spawn: (options) => {
      acp = new FakeAcp(options);
      acp.trusted = false;
      return acp;
    },
    resolveExecutable: () => "/bin/vibe-acp",
    baseEnv: {},
    initTimeoutMs: 500,
  });
  const result = await session.start();
  expect(acp?.sent("_trust/decision")).toEqual([{ sessionId: SESSION_ID, decision: "trust_cwd", cwd: "/w" }]);
  expect(acp?.sent("session/new")).toHaveLength(2);
  expect(result.agent_session_id).toBe(`${SESSION_ID}-2`);
  await session.stop();
});

const ALLOWED = { outcome: { outcome: "selected", optionId: "allow_once" } } as const;
const REFUSED = { outcome: { outcome: "selected", optionId: "reject_once" } } as const;
/** Each permission mode, with or without Vibe's Smart Approve, and an exploration. */
const MODES: [Partial<SessionStartParams>, boolean][] = [
  [{ permission_mode: "default" }, false],
  [{ permission_mode: "plan" }, false],
  [{ permission_mode: "accept_edits" }, false],
  [{ permission_mode: "auto" }, true],
  [{ permission_mode: "auto" }, false],
  [{ permission_mode: "bypass_permissions" }, false],
  [{ permission_mode: "default", read_only: true }, false],
];

test("Chauffeur's own tools, the board's included, run without asking in every permission mode and in an exploration", async () => {
  for (const [params, smartApprove] of MODES) {
    const { session, acp, host } = await started(params, smartApprove);
    session.send("Put the steps on the board");
    await flush();
    for (const name of ["list_repos", "read_board", "update_board"]) {
      acp.update({ sessionUpdate: "tool_call", toolCallId: name, title: `mcp_chauffeur.${name}`, kind: "other", status: "pending", rawInput: {} });
      expect(await acp.askPermission(name)).toEqual(ALLOWED);
    }
    expect(host.types()).not.toContain("permission_request");
    acp.endPrompt();
    await session.stop();
  }
});

test("a design chat's session is given the design browser only, without Chauffeur's tools", async () => {
  const { session, acp } = await started({ design_dir: "/w/.chauffeur/designs/c1" });
  const [opened] = acp.sent("session/new") as { mcpServers: { name: string }[] }[];
  expect(opened?.mcpServers.map((server) => server.name)).toEqual(["headless-browser"]);
  await session.stop();
});

test("a resumed session is served the board's tools afresh, its instructions not given again", async () => {
  const host = new FakeHost();
  let acp: FakeAcp | undefined;
  const session = new VibeSession({ ...BASE, resume_session_id: SESSION_ID, append_system_prompt: "Keep the board." }, host, {
    spawn: (options) => (acp = new FakeAcp(options)),
    resolveExecutable: () => "/bin/vibe-acp",
    baseEnv: {},
    initTimeoutMs: 500,
  });
  await session.start();
  const [loaded] = acp?.sent("session/load") as { mcpServers: { type: string; name: string; url: string; headers: { name: string; value: string }[] }[] }[];
  const [server] = loaded?.mcpServers ?? [];
  expect([server?.type, server?.name]).toEqual(["http", "chauffeur"]);
  const listed = await fetch(server?.url ?? "", {
    method: "POST",
    headers: { authorization: server?.headers[0]?.value ?? "", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const { result } = (await listed.json()) as { result: { tools: { name: string }[] } };
  expect(result.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["read_board", "update_board"]));
  session.send("Go on");
  await flush();
  const [prompt] = acp?.sent("session/prompt") as { prompt: { text: string }[] }[];
  expect(prompt?.prompt.map((block) => block.text)).toEqual(["Go on"]);
  await session.stop();
});

test("Vibe's edit of the board is refused in its permission request, its step stopped and Vibe told to use update_board", async () => {
  const board = "/w/.chauffeur/board.json";
  const { session, acp, host } = await started({ board_file: board });
  session.send("Rename the step in the board's file");
  await flush();
  acp.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Writing board.json", kind: "edit", status: "pending", rawInput: { path: ".chauffeur/board.json", content: "{}" } });
  expect(await acp.askPermission("t1")).toEqual(REFUSED);
  expect(acp.notifications).toEqual([{ method: "session/cancel", params: { sessionId: SESSION_ID } }]);
  acp.endPrompt({ stopReason: "cancelled" });
  await flush();
  const prompts = acp.sent("session/prompt") as { prompt: { text: string }[] }[];
  expect(prompts[1]?.prompt[0]?.text).toContain(`${board} is this workspace's board, which Chauffeur keeps: change it with the update_board tool`);
  expect(host.types()).not.toContain("permission_request");
  acp.endPrompt();
  await session.stop();
});
/** A clone with a Claude Code memory, and the Claude config folder that holds it. */
function cloneWithMemory(index: string): { clone: string; config: string; dir: string; remove: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "session-memory-")));
  const [clone, config] = [join(root, "web"), join(root, "claude")];
  const dir = memoryDir(config, clone);
  mkdirSync(clone);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "MEMORY.md"), index);
  return { clone, config, dir, remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("a new Vibe session is given the memory of the workspace's repos after Chauffeur's instructions; a resumed one is given none", async () => {
  const web = cloneWithMemory("- Deploy staging first\n");
  try {
    const params = { memory_clones: [web.clone], env: { CLAUDE_CONFIG_DIR: web.config }, append_system_prompt: "Work in Chauffeur.", prompt: "Hello" };
    const { session, acp, result } = await started(params);
    await flush();
    const [first] = acp.sent("session/prompt") as { prompt: { type: string; text: string }[] }[];
    const instructions = first?.prompt[0]?.text ?? "";
    expect(instructions.startsWith("<chauffeur-instructions>\nWork in Chauffeur.\n\n")).toBe(true);
    expect(instructions).toContain(`<user-memory path="${web.dir}/MEMORY.md">\n- Deploy staging first\n</user-memory>`);
    expect(result.memory).toEqual([{ clone: web.clone, chars: 22, cut: false }]);
    await session.stop();

    const resumed = await started({ ...params, resume_session_id: SESSION_ID });
    await flush();
    expect(JSON.stringify(resumed.acp.sent("session/prompt"))).not.toContain("user-memory");
    expect(resumed.result.memory).toBeUndefined();
    await resumed.session.stop();
  } finally {
    web.remove();
  }
});
