// Setup D, "shared Playwright": one process owned by Chauffeur, the Playwright library, one
// Chromium it launches over --remote-debugging-pipe (no CDP port), one browser context per chat.
// `node|bun shared-playwright.mjs --socket <path> [--chrome <path>]` answers MCP (newline-delimited
// JSON-RPC) on a Unix socket: each connection is one chat, its context closed with the connection.
// Agents reach it through the prototype's byte pipe (`chauffeur-browser-study mcp --socket`).
//
// The snapshot is Playwright's own `page.ariaSnapshot({ mode: "ai" })`, refs resolved by the
// `aria-ref=` selector, as @playwright/mcp does. No tool reaches past the chat's own pages: there
// is no browser-wide code execution, and `browser_evaluate` runs in the page.
import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";

const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
const socket = flag("--socket");
const executablePath = process.argv.includes("--chrome") ? flag("--chrome") : undefined;
/** Console messages and requests kept per chat, the newest ones. */
const KEEP = 200;
const SETTLE_MS = 500;

const browser = await chromium.launch({ executablePath, headless: true, args: ["--mute-audio", "--hide-scrollbars"] });
let stopping = false;
browser.on("disconnected", () => {
  if (stopping) return;
  console.error("the browser exited: every chat's pages are gone");
  process.exit(1);
});

function keep(list, entry) {
  list.push(entry);
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
}

async function openChat() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const chat = { context, console: [], requests: [], page: null };
  const watch = (page) => {
    chat.page = page;
    // STUDY_NO_CAPTURE=1: no console or request listener, to see what Playwright itself retains.
    if (process.env.STUDY_NO_CAPTURE) return;
    page.on("console", (m) => keep(chat.console, `[${m.type()}] ${m.text().slice(0, 500)}`));
    page.on("request", (r) => keep(chat.requests, `${r.method()} ${r.url().slice(0, 300)}`));
    chat.page = page;
  };
  context.on("page", watch);
  await context.newPage();
  return chat;
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

async function snapshot(chat) {
  const page = chat.page;
  return text(`### Page\n- Page URL: ${page.url()}\n- Page Title: ${await page.title()}\n\`\`\`yaml\n${await page.ariaSnapshot({ mode: "ai" })}\n\`\`\``);
}

async function settle(page) {
  await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(SETTLE_MS);
}

const TOOLS = {
  async browser_navigate(chat, { url }) {
    await chat.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await settle(chat.page);
    return snapshot(chat);
  },
  browser_snapshot: (chat) => snapshot(chat),
  async browser_click(chat, { target }) {
    await chat.page.locator(`aria-ref=${target}`).click({ timeout: 5_000 });
    await settle(chat.page);
    return snapshot(chat);
  },
  async browser_type(chat, { target, text: value, submit }) {
    const field = chat.page.locator(`aria-ref=${target}`);
    await field.fill(value, { timeout: 5_000 });
    if (submit) await field.press("Enter");
    await settle(chat.page);
    return snapshot(chat);
  },
  async browser_take_screenshot(chat) {
    const png = await chat.page.screenshot({ type: "png", scale: "css" });
    return { content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] };
  },
  async browser_evaluate(chat, { function: fn }) {
    // Runs in the page's main world: the page's own reach, never the server's or the browser's.
    const value = await chat.page.evaluate(`(${fn})()`);
    return text(`### Result\n${JSON.stringify(value)}`);
  },
  async browser_tabs(chat) {
    const pages = chat.context.pages();
    return text(`### Open tabs\n${(await Promise.all(pages.map(async (p, i) => `- ${i}: [${await p.title()}](${p.url()})`))).join("\n")}`);
  },
  browser_console_messages: (chat) => text(chat.console.join("\n")),
  browser_network_requests: (chat) => text(chat.requests.join("\n")),
};

const SCHEMAS = {
  browser_navigate: { url: { type: "string" } },
  browser_snapshot: {},
  browser_click: { target: { type: "string" }, element: { type: "string" } },
  browser_type: { target: { type: "string" }, text: { type: "string" }, submit: { type: "boolean" } },
  browser_take_screenshot: { scale: { type: "string" } },
  browser_evaluate: { function: { type: "string" } },
  browser_tabs: { action: { type: "string" } },
  browser_console_messages: {},
  browser_network_requests: {},
};

async function respond(chat, request) {
  const { method, params = {} } = request;
  if (method === "initialize")
    return { protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "shared-playwright", version: "0" } };
  if (method === "tools/list")
    return { tools: Object.entries(SCHEMAS).map(([name, properties]) => ({ name, description: name, inputSchema: { type: "object", properties } })) };
  if (method === "tools/call") {
    const tool = TOOLS[params.name];
    if (!tool) return { content: [{ type: "text", text: `### Error\nunknown tool ${params.name}` }], isError: true };
    try {
      return await tool(chat, params.arguments ?? {});
    } catch (error) {
      return { content: [{ type: "text", text: `### Error\n${String(error.message).slice(0, 2000)}` }], isError: true };
    }
  }
  return {};
}

rmSync(socket, { force: true });
const server = createServer(async (connection) => {
  const chat = await openChat();
  const lines = createInterface({ input: connection });
  let queue = Promise.resolve();
  lines.on("line", (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    if (request.id === undefined) return;
    // One chat's calls run in order, as an agent sends them.
    queue = queue.then(async () => {
      const result = await respond(chat, request);
      if (!connection.destroyed) connection.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    });
  });
  const close = () => queue.then(() => chat.context.close()).catch(() => {});
  connection.on("close", close);
  connection.on("error", () => {});
});
// The study's own view of every page (isolation checks), on a socket of its own: never a tool.
const admin = createServer((connection) => {
  const pages = browser.contexts().flatMap((c) => c.pages().map((p) => p.url()));
  connection.end(`${JSON.stringify(pages)}\n`);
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
