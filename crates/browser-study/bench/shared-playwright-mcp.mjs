// Setup D-mcp: setup D's shared process (one Playwright, one Chrome over a pipe, a context per
// chat), but each chat gets @playwright/mcp's whole tool set, built in this process on the chat's
// context with `createConnection(config, contextGetter)`. Tool parity with playwright-mcp for free.
// `node|bun shared-playwright-mcp.mjs --socket <path> [--chrome <path>]`, same socket protocol as D.
//
// The relay below drops browser_run_code_unsafe: it hands the agent `page`, whose
// `context().browser()` reaches every chat's context. In Chauffeur the sidecar would declare only
// the allowed tools to Claude and Codex, which filters the same way.
import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createConnection } from "@playwright/mcp";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
const socket = flag("--socket");
const executablePath = process.argv.includes("--chrome") ? flag("--chrome") : undefined;
const DENIED = new Set(["browser_run_code_unsafe"]);

const browser = await chromium.launch({ executablePath, headless: true, args: ["--mute-audio", "--hide-scrollbars"] });
let stopping = false;
browser.on("disconnected", () => {
  if (stopping) return;
  console.error("the browser exited: every chat's pages are gone");
  process.exit(1);
});

let chats = 0;
rmSync(socket, { force: true });
const server = createServer(async (connection) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const mcp = await createConnection(
    { browser: { isolated: false }, outputDir: join(tmpdir(), `shared-playwright-mcp-${process.pid}-${++chats}`) },
    async () => context,
  );
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  await mcp.connect(new StdioServerTransport(toServer, fromServer));

  // Requests: a denied tool is answered here and never reaches the server.
  createInterface({ input: connection }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method === "tools/call" && DENIED.has(message.params?.name)) {
      connection.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "### Error\nThis tool is not available." }], isError: true } })}\n`);
      return;
    }
    toServer.write(`${line}\n`);
  });
  // Answers: the tool list loses the denied tools.
  createInterface({ input: fromServer }).on("line", (line) => {
    const message = JSON.parse(line);
    if (Array.isArray(message.result?.tools)) message.result.tools = message.result.tools.filter((t) => !DENIED.has(t.name));
    if (!connection.destroyed) connection.write(`${JSON.stringify(message)}\n`);
  });
  connection.on("close", () => {
    mcp.close().catch(() => {});
    context.close().catch(() => {});
  });
  connection.on("error", () => {});
});
// The study's own view of every page (isolation checks), on a socket of its own: never a tool.
const admin = createServer((connection) => {
  connection.end(`${JSON.stringify(browser.contexts().flatMap((c) => c.pages().map((p) => p.url())))}\n`);
});
rmSync(`${socket}.admin`, { force: true });
admin.listen(`${socket}.admin`);
server.listen(socket, () => console.error(`ready ${process.versions.bun ? "bun" : "node"}`));

const stop = async () => {
  stopping = true;
  server.close();
  admin.close();
  await browser.close().catch(() => {});
  rmSync(socket, { force: true });
  rmSync(`${socket}.admin`, { force: true });
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
