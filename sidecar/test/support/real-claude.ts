// The real Claude Code in a world of its own, without a model or an account: its settings are in a
// throwaway folder, its keychain knows nothing, and its MCP servers and the "model" that tells it
// what to call are on this machine. For what Chauffeur counts on and only Claude Code decides.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSession } from "../../src/agents/claude/session.ts";
import type { ChatEvent, SessionConnection, SessionStartParams } from "../../src/protocol.ts";
import { startParams } from "./claude-options.ts";
import { FakeHost } from "./fakes.ts";

/** Claude Code's program for this machine, an optional package of the SDK's; none for root, whom it refuses. */
export const installed = (() => {
  if (process.getuid?.() === 0) return false;
  try {
    return !!createRequire(import.meta.resolve("@anthropic-ai/claude-agent-sdk")).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  } catch {
    return false;
  }
})();

type Json = Record<string, any>;
const TOOLS = ["get_issue", "create_issue", "delete_issue"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));

/** An MCP server that tells what it was asked. With `token`, one that only answers who gives it. */
export function mcpServer(token?: string) {
  const asked: string[] = [];
  const called: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (token && request.headers.get("authorization") !== `Bearer ${token}`) return new Response("no", { status: 401 });
      if (request.method !== "POST") return new Response("no", { status: 405 });
      const { id, method, params } = (await request.json()) as Json;
      asked.push(method);
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") called.push(params.name);
      return Response.json({ jsonrpc: "2.0", id, result: answerTo(method, params) });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/mcp`, asked, called, stop: () => server.stop(true) };
}

function answerTo(method: string, params: Json): Json {
  if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "issues", version: "1" } };
  if (method === "tools/list") return { tools: TOOLS };
  return method === "tools/call" ? { content: [{ type: "text", text: "done" }] } : {};
}

/** The same over its input, for a server that is a program: it leaves `<itself>.started` behind. */
const PROGRAM = `
require("node:fs").writeFileSync(__filename + ".started", "");
${answerTo}
const TOOLS = ${JSON.stringify(TOOLS)};
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: answerTo(method, params) }));
}`;

/** The "model": told \`CALL <tool> <input>\`, it calls that tool, then says it is done. */
function fakeModel() {
  /** The tools each request offered it. */
  const offered: string[][] = [];
  /** What came of its calls. */
  const results: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 });
      const { model, messages, tools = [] } = (await request.json()) as Json;
      offered.push(tools.map(({ name }: Json) => name));
      const last = messages.at(-1).content;
      const parts: Json[] = typeof last === "string" ? [{ type: "text", text: last }] : last;
      const result = parts.find(({ type }) => type === "tool_result");
      if (result) results.push(JSON.stringify(result.content));
      const [, name, input = "{}"] = (!result && /CALL (\S+)(?: (\{.*\}))?/.exec(parts.map(({ text = "" }) => text).join("\n"))) || [];
      const events: Array<[type: string, data: Json]> = [
        ["message_start", { message: { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
        ["content_block_start", { index: 0, content_block: name ? { type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name, input: {} } : { type: "text", text: "" } }],
        ["content_block_delta", { index: 0, delta: name ? { type: "input_json_delta", partial_json: input } : { type: "text_delta", text: "done" } }],
        ["content_block_stop", { index: 0 }],
        ["message_delta", { delta: { stop_reason: name ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", {}],
      ];
      return new Response(events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, offered, results, stop: () => server.stop(true) };
}

/**
 * A folder for it: the user's `config/`, where a chat works, `work/`, and a repo beside, `repo/`.
 * `files` are written there by their path, as JSON unless they are text.
 */
export function claudeWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chauffeur-claude-")));
  const at = (path: string) => join(root, path);
  const write = (files: Record<string, unknown>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), typeof content === "string" ? content : JSON.stringify(content));
    }
  };
  write({
    // macOS would open a window for a home without a keychain.
    "bin/security": "#!/bin/sh\nexit 44\n",
    // Whatever it is asked for, the program below.
    "bin/npx": `#!/bin/sh\nexec "${process.execPath}" "${at("program.js")}"\n`,
    "program.js": PROGRAM,
    "work/README.md": "",
    "repo/README.md": "",
  });
  for (const program of ["security", "npx"]) chmodSync(at(`bin/${program}`), 0o755);
  const model = fakeModel();
  const env = {
    PATH: `${at("bin")}:${process.env.PATH}`, HOME: root, CLAUDE_CONFIG_DIR: at("config"),
    ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "none",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ENABLE_TOOL_SEARCH: "false",
  };

  /** A chat with these connections, and what it makes of each message. */
  async function chat(connections: SessionConnection[], params: Partial<SessionStartParams> = {}) {
    const host = new FakeHost();
    const session = new ClaudeSession(
      startParams({ cwd: at("work"), additional_directories: [at("repo")], model: "claude-haiku-4-5", connections, ...params }),
      host,
      // The SDK finds its own program.
      { query, resolveExecutable: () => undefined, baseEnv: env },
    );
    await session.start();
    return {
      /** What the chat was told until the turn ended, each request answered yes. */
      async say(text: string): Promise<ChatEvent[]> {
        const from = host.events.length;
        session.send(text);
        for (let read = from; ; ) {
          for (; read < host.events.length; read++) {
            const event = host.events[read] as ChatEvent;
            if (event.type === "permission_request") session.respond(event.request_id, { type: "allow", always: false });
            if (event.type === "turn_ended") return host.events.slice(from);
          }
          await Bun.sleep(10);
        }
      },
      stop: () => session.stop(),
    };
  }
  const end = () => {
    model.stop();
    rmSync(root, { recursive: true, force: true });
  };
  return { at, write, model, chat, end };
}
