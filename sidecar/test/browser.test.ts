// Chauffeur's browser (docs/adr/shared-browser-for-agents.md). The buffers are tested alone; the
// host is tested with the machine's Google Chrome (CHAUFFEUR_TEST_CHROME, else the usual install),
// and those tests are skipped where there is none. Chrome runs headless in temporary profiles.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Browser, chromium } from "playwright-core";
import { addressOf, opens } from "../src/browser/address.ts";
import { BrowserHost } from "../src/browser/client.ts";
import { BrowserPool } from "../src/browser/host.ts";
import { Capture, KEEP, Ring } from "../src/browser/capture.ts";
import type { BrowserResult } from "../src/browser/tools.ts";
import { silentLogger } from "../src/log.ts";

describe("the console and network buffers", () => {
  test("keep the newest entries only", () => {
    const ring = new Ring<number>(3);
    for (let i = 0; i < 10; i++) ring.push(i);
    expect(ring.items()).toEqual([7, 8, 9]);
  });

  test("stay bounded on a talkative page, and release the console's objects as they go", () => {
    const handlers = new Map<string, (event: any) => void>();
    const sent: string[] = [];
    const capture = new Capture();
    capture.listen({
      on: ((event: string, handler: (event: any) => void) => handlers.set(event, handler)) as never,
      send: (async (method: string) => {
        sent.push(method);
        return {};
      }) as never,
    });
    const log = handlers.get("Runtime.consoleAPICalled")!;
    const request = handlers.get("Network.requestWillBeSent")!;
    for (let i = 0; i < 1_000; i++) {
      log({ type: i % 2 ? "log" : "error", args: [{ type: "string", value: `line ${i} ${"x".repeat(5_000)}` }] });
      // Requests that never finish (a long poll) must not pile up either.
      request({ requestId: `r${i}`, type: "XHR", request: { method: "GET", url: `http://localhost/poll?${i}` } });
    }
    expect(capture.console.length).toBe(KEEP);
    expect(capture.requests.length).toBe(KEEP);
    expect(capture.console.items()[0]!.text.startsWith("line 800")).toBe(true);
    expect(capture.console.items().every((entry) => entry.text.length <= 2_001)).toBe(true);
    expect(sent.filter((method) => method === "Runtime.releaseObjectGroup")).toHaveLength(1_000 / 50);
    expect((capture as unknown as { pending: Map<string, unknown> }).pending.size).toBeLessThanOrEqual(KEEP);
  });
});

describe("the addresses the browser opens", () => {
  const opened = (given: string, files?: string) => {
    const address = addressOf(given);
    return address && opens(address, files) ? address.href : undefined;
  };

  test("are the web's, a local server's included, whatever way they are written", () => {
    expect(opened("https://example.com/a?b#c")).toBe("https://example.com/a?b#c");
    expect(opened("HTTP://example.com")).toBe("http://example.com/");
    expect(opened("example.com/docs")).toBe("https://example.com/docs");
    expect(opened("example.com:8080/docs")).toBe("https://example.com:8080/docs");
    for (const local of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) expect(opened(`${local}/x`)).toBe(`http://${local}/x`);
    expect(opened("about:blank")).toBe("about:blank");
  });

  test("are never a local file's, the browser's own nor a script's", () => {
    for (const given of [
      "file:///etc/hosts",
      "FILE:///etc/hosts",
      " file:///etc/hosts",
      "file://localhost/etc/hosts",
      "view-source:file:///etc/hosts",
      "view-source:https://example.com",
      "chrome://version",
      "about:version",
      "devtools://devtools/bundled/inspector.html",
      "data:text/html,<h1>x</h1>",
      "javascript:alert(1)",
      "blob:https://example.com/1",
      "filesystem:https://example.com/x",
      "ftp://example.com",
      "",
    ]) {
      expect({ given, opened: opened(given) }).toEqual({ given, opened: undefined });
    }
    // A URL's reader drops a line break: what is checked is what the browser gets.
    expect(opened("fi\nle:///etc/hosts")).toStartWith("https://file/");
  });

  test("are, in a design chat, its own folder's files too, and no other's", () => {
    const root = mkdtempSync(join(tmpdir(), "chauffeur-addresses-"));
    const folder = join(root, "design");
    mkdirSync(join(folder, "sign in"), { recursive: true });
    mkdirSync(join(root, "design-2"));
    writeFileSync(join(folder, "sign in", "a.html"), "");
    writeFileSync(join(root, "note.md"), "");
    writeFileSync(join(root, "design-2", "a.html"), "");
    symlinkSync(join(root, "note.md"), join(folder, "link.html"));
    const url = (...path: string[]) => pathToFileURL(join(root, ...path)).href;
    expect(opened(`${url("design", "sign in", "a.html")}?state=empty`, folder)).toEndWith("/design/sign%20in/a.html?state=empty");
    expect(opened("https://example.com", folder)).toBe("https://example.com/");
    for (const other of [url("note.md"), url("design-2", "a.html"), `${url("design")}/../note.md`, `${url("design")}/%2e%2e/note.md`, url("design", "link.html"), url("design", "none.html")]) {
      expect({ other, opened: opened(other, folder) }).toEqual({ other, opened: undefined });
    }
    expect(opened(url("design", "sign in", "a.html"))).toBeUndefined();
    rmSync(root, { recursive: true });
  });
});

const CHROME = [process.env.CHAUFFEUR_TEST_CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find(
  (path): path is string => !!path && existsSync(path),
);
/** Each chat's folder, as the daemon would make it, under a temporary home. */
const HOME = mkdtempSync(join(tmpdir(), "chauffeur-browser-test-"));
// Each chat's folder, made as the daemon makes it before the chat's session starts.
const place = (chat: string) => {
  const dir = join(HOME, chat);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { chrome: CHROME, dir };
};
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const HOST_COMMAND = [process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "browser-host"];

function textOf(result: BrowserResult): string {
  return result.content.map((item) => (item.type === "text" ? item.text : `[${item.mimeType}]`)).join("\n");
}

/** The processes under `pid`, all levels, with their command lines. */
function tree(pid: number): Array<{ pid: number; command: string }> {
  const out = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,command="]).stdout.toString();
  const rows = out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
  const found: Array<{ pid: number; command: string }> = [];
  const visit = (parent: number) => {
    for (const row of rows.filter((r) => r.ppid === parent)) {
      found.push(row);
      visit(row.pid);
    }
  };
  visit(pid);
  return found;
}

const renderers = (pid: number) => tree(pid).filter((p) => p.command.includes("--type=renderer")).length;

async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(100);
  }
  return check();
}

describe.skipIf(!CHROME)("the browser host", () => {
  let site: ReturnType<typeof Bun.serve>;
  let origin = "";
  let host: BrowserHost;
  const call = (chat: string, tool: Parameters<BrowserHost["call"]>[1], args: unknown = {}) => host.call(chat, tool, args, place(chat));
  const evaluate = async (chat: string, fn: string) => textOf(await call(chat, "browser_evaluate", { function: fn }));

  beforeAll(() => {
    site = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const cookies = request.headers.get("cookie") ?? "";
        const html = (body: string, headers: Record<string, string> = {}) =>
          new Response(`<!doctype html><title>t</title>${body}`, { headers: { "content-type": "text/html", ...headers } });
        if (url.pathname === "/login") {
          const name = url.searchParams.get("name") ?? "";
          return html(`<script>localStorage.setItem("agent", ${JSON.stringify(name)}); document.cookie = "script=${name}"</script>signed in`, {
            "set-cookie": `session=${name}; HttpOnly; Path=/`,
          });
        }
        if (url.pathname === "/whoami") return new Response(/session=([^;]+)/.exec(cookies)?.[1] ?? "nobody");
        if (url.pathname === "/chatty") return html(`<script>for (let i = 0; i < 500; i++) console.log("chatty " + i)</script>`);
        if (url.pathname === "/dialog") return html(`<button onclick="document.title = confirm('Sure?') ? 'yes' : 'no'">Ask</button>`);
        if (url.pathname === "/report.txt") {
          return new Response("quarterly numbers", { headers: { "content-type": "text/plain", "content-disposition": 'attachment; filename="report.txt"' } });
        }
        if (url.pathname === "/files") return html(`<h1>Files</h1><a href="/report.txt">Get report</a>`);
        if (url.pathname === "/outer") return html(`<h1>Outer</h1><iframe src="http://127.0.0.1:${url.port}/inner"></iframe>`);
        if (url.pathname === "/inner") return html(`<script>setTimeout(() => { console.log("from the iframe"); fetch("/iframe-ping?n=1") }, 400)</script>inner`);
        if (url.pathname === "/iframe-ping") return new Response("pong");
        if (url.pathname === "/long") {
          const items = Array.from({ length: 200 }, (_, i) => `<li>Item number ${i}</li>`).join("");
          return html(`<button onclick="document.querySelector('li').textContent = 'Changed item'">Change</button><ul>${items}</ul>`);
        }
        if (url.pathname === "/echo") return Response.json({ echoed: await request.text(), token: request.headers.get("x-token") });
        if (url.pathname === "/tools") {
          return html(`<div id="card" draggable="true" ondragstart="event.dataTransfer.setData('text', 'card')">Card</div>
<div id="bin" role="region" aria-label="Bin" style="width:200px;height:100px;border:1px solid"
  ondragover="event.preventDefault()"
  ondrop="event.preventDefault(); const f = [...event.dataTransfer.files]; document.title = f.length ? 'files ' + f.map((x) => x.name + ':' + x.size).join(',') : 'dropped ' + event.dataTransfer.getData('text')">Bin</div>
<button>Save draft</button><button>Save</button><p>Plain words here</p>
<script>fetch('/echo', { method: 'POST', headers: { 'x-token': 'abc' }, body: 'ping' })</script>`);
        }
        return html(`<h1>home</h1><a href="/login" target="_blank">open</a>`);
      },
    });
    origin = `http://localhost:${site.port}`;
    host = new BrowserHost({ command: HOST_COMMAND, log: silentLogger });
  });

  // Closing Chrome takes a few seconds on a busy machine.
  afterAll(async () => {
    await host.stop();
    site.stop(true);
  }, 30_000);

  test(
    "two chats share one browser but see neither each other's cookies, HttpOnly included, nor storage, nor tabs",
    async () => {
      await call("a", "browser_navigate", { url: `${origin}/login?name=alice` });
      await call("b", "browser_navigate", { url: `${origin}/` });
      expect(await evaluate("a", "async () => (await fetch('/whoami')).text()")).toContain('"alice"');
      expect(await evaluate("b", "async () => (await fetch('/whoami')).text()")).toContain('"nobody"');
      expect(await evaluate("b", "() => [document.cookie, localStorage.getItem('agent')]")).toContain('""');
      expect(await evaluate("b", "() => localStorage.getItem('agent')")).toContain("null");
      await call("a", "browser_tabs", { action: "new", url: `${origin}/` });
      expect(textOf(await call("a", "browser_tabs", { action: "list" })).match(/^- \d/gm)).toHaveLength(2);
      expect(textOf(await call("b", "browser_tabs", { action: "list" })).match(/^- \d/gm)).toHaveLength(1);
      // One Chrome for both chats.
      const chromes = tree(host.pid!).filter((p) => p.command.includes(CHROME!) && !p.command.includes("--type="));
      expect(chromes).toHaveLength(1);
    },
    60_000,
  );

  test(
    "a chat's code runs in its page, without the host's reach, and the page sees the user's Chrome",
    async () => {
      const seen = await evaluate("a", "() => [typeof process, typeof Bun, typeof require, navigator.webdriver, navigator.userAgent.includes('HeadlessChrome')]");
      expect(JSON.parse(seen.replace("### Result\n", ""))).toEqual(["undefined", "undefined", "undefined", false, false]);
    },
    30_000,
  );

  test(
    "the console keeps the latest 200 messages of a talkative page",
    async () => {
      await call("c", "browser_navigate", { url: `${origin}/chatty` });
      const lines = textOf(await call("c", "browser_console_messages")).split("\n");
      expect(lines).toHaveLength(KEEP);
      expect(lines.at(-1)).toContain("chatty 499");
      expect(lines[0]).toContain("chatty 300");
      expect(textOf(await call("c", "browser_network_requests"))).toContain(`[GET] ${origin}/chatty => 200`);
    },
    30_000,
  );

  test(
    "drag, drop, resize, emulate media, find and one request's detail act on the chat's own tab",
    async () => {
      // Refs come from the chat's latest snapshot, as an agent takes them.
      let tree = textOf(await call("t", "browser_navigate", { url: `${origin}/tools` }));
      const ref = (pattern: RegExp) => pattern.exec(tree)?.[1];
      await call("t", "browser_drag", { startTarget: ref(/generic \[ref=(\w+)\][^\n]*: Card/), endTarget: ref(/region "Bin" \[ref=(\w+)\]/) });
      tree = textOf(await call("t", "browser_snapshot"));
      expect(await evaluate("t", "() => document.title")).toContain("dropped card");

      const file = join(import.meta.dir, "..", "package.json");
      await call("t", "browser_drop", { target: ref(/region "Bin" \[ref=(\w+)\]/), paths: [file] });
      expect(await evaluate("t", "() => document.title")).toContain(`files package.json:${Bun.file(file).size}`);

      expect(textOf(await call("t", "browser_resize", { width: 390, height: 844 }))).toContain("390 × 844");
      expect(await evaluate("t", "() => [innerWidth, innerHeight]")).toContain("390");

      const scheme = "() => matchMedia('(prefers-color-scheme: light)').matches + ' ' + matchMedia('print').matches";
      await call("t", "browser_emulate_media", { colorScheme: "light", media: "print" });
      expect(await evaluate("t", scheme)).toContain("true true");
      await call("t", "browser_emulate_media", { colorScheme: null, media: null });
      expect(await evaluate("t", scheme)).not.toContain("true true");

      const found = textOf(await call("t", "browser_find", { role: "button", name: "Save", exact: true }));
      expect(found).toContain("1 element match");
      expect(found).toMatch(/button "Save" \[ref=\w+\]/);
      expect(textOf(await call("t", "browser_find", { role: "button", name: "Save" }))).toContain("2 elements match");
      expect(textOf(await call("t", "browser_find", { text: "Plain words" }))).toContain("Plain words here");

      const list = textOf(await call("t", "browser_network_requests"));
      const id = Number(/#(\d+) \[POST\] [^\n]*\/echo => 200/.exec(list)?.[1]);
      const detail = textOf(await call("t", "browser_network_request", { id }));
      expect(detail).toContain("x-token: abc");
      expect(detail).toContain("### Request body\nping");
      expect(detail).toContain('"echoed":"ping"');
      // Numbers are the chat's own: another chat's same number is never this chat's request.
      expect(textOf(await call("b", "browser_network_request", { id }))).not.toContain("x-token: abc");
    },
    60_000,
  );

  test(
    "downloads and PDFs land in the chat's own folder, emptied when its context closes",
    async () => {
      const tree = textOf(await call("p", "browser_navigate", { url: `${origin}/files` }));
      const link = /link "Get report" \[ref=(\w+)\]/.exec(tree)?.[1];
      const clicked = textOf(await call("p", "browser_click", { target: link }));
      const saved = join(HOME, "p", "downloads", "report.txt");
      expect(clicked).toContain(`### Downloads\n- report.txt saved to ${saved}`);
      expect(await Bun.file(saved).text()).toBe("quarterly numbers");
      // A second download of the same name keeps the first.
      expect(textOf(await call("p", "browser_click", { target: link }))).toContain("report (2).txt");

      const pdf = textOf(await call("p", "browser_pdf_save", { filename: "files" }));
      const path = join(HOME, "p", "downloads", "files.pdf");
      expect(pdf).toContain(path);
      expect((await Bun.file(path).text()).startsWith("%PDF")).toBe(true);
      expect(readdirSync(join(HOME, "p", "downloads")).sort()).toEqual(["files.pdf", "report (2).txt", "report.txt"]);

      await host.closeChat("p");
      expect(existsSync(join(HOME, "p", "downloads"))).toBe(false);
    },
    60_000,
  );

  test(
    "an iframe of another site, in its own process, reaches the chat's console and network too",
    async () => {
      await call("o", "browser_navigate", { url: `${origin}/outer` });
      await Bun.sleep(800);
      const port = new URL(origin).port;
      expect(textOf(await call("o", "browser_network_requests"))).toContain(`[GET] http://127.0.0.1:${port}/iframe-ping?n=1 => 200`);
      expect(textOf(await call("o", "browser_console_messages"))).toContain("[info] from the iframe");
      expect(textOf(await call("b", "browser_network_requests"))).not.toContain("iframe-ping");
      await host.closeChat("o");
    },
    60_000,
  );

  test(
    "an interrupted call answers at once, and the chat's next call is not held behind it",
    async () => {
      await call("i", "browser_navigate", { url: `${origin}/` });
      const interrupt = new AbortController();
      const started = Date.now();
      const waiting = host.call("i", "browser_wait_for", { time: 25 }, place("i"), interrupt.signal);
      setTimeout(() => interrupt.abort(), 300);
      const answer = await waiting;
      expect(answer.isError).toBe(true);
      expect(textOf(answer)).toContain("cancelled: the user interrupted the turn");
      expect(Date.now() - started).toBeLessThan(2_000);
      const next = Date.now();
      expect(textOf(await call("i", "browser_snapshot"))).toContain("Page Title: t");
      expect(Date.now() - next).toBeLessThan(5_000);
      // A signal already aborted answers without running anything.
      const aborted = new AbortController();
      aborted.abort();
      expect(textOf(await host.call("i", "browser_snapshot", {}, place("i"), aborted.signal))).toContain("cancelled");
      await host.closeChat("i");
    },
    30_000,
  );

  test(
    "after an action the agent gets only what changed since its last snapshot, and the whole on demand",
    async () => {
      const whole = textOf(await call("s", "browser_navigate", { url: `${origin}/long` }));
      expect(whole).toContain("Item number 199");
      const button = /button "Change" \[ref=(\w+)\]/.exec(whole)?.[1];
      const changed = textOf(await call("s", "browser_click", { target: button }));
      expect(changed).toContain("changes since the last snapshot");
      expect(changed).toContain("Changed item");
      expect(changed).not.toContain("Item number 199");
      expect(changed.length * 5).toBeLessThan(whole.length);
      expect(textOf(await call("s", "browser_click", { target: button }))).toContain("(no change since the last snapshot)");
      const again = textOf(await call("s", "browser_snapshot"));
      expect(again).toContain("Item number 199");
      expect(again).toContain("Changed item");
      await host.closeChat("s");
    },
    30_000,
  );

  test(
    "a chat's logins come back with its next context, never in another chat's, and browser_close forgets them",
    async () => {
      const whoami = async (chat: string) => evaluate(chat, "async () => (await (await fetch('/whoami')).text()) + ' ' + localStorage.getItem('agent')");
      await call("L", "browser_navigate", { url: `${origin}/login?name=lea` });
      expect(await whoami("L")).toContain("lea lea");
      await host.closeChat("L");
      const saved = join(HOME, "L", "state.json");
      expect((await stat(saved)).mode & 0o777).toBe(0o600);
      expect(await Bun.file(saved).text()).toContain('"session"');

      // The chat's next session: logged in again, the HttpOnly cookie and localStorage included.
      await call("L", "browser_navigate", { url: `${origin}/` });
      expect(await whoami("L")).toContain("lea lea");
      // Another chat (another folder, as another workspace's) is not.
      await call("M", "browser_navigate", { url: `${origin}/` });
      expect(await whoami("M")).toContain("nobody null");

      expect(textOf(await call("L", "browser_close"))).toContain("saved logins forgotten");
      expect(existsSync(saved)).toBe(false);
      await call("L", "browser_navigate", { url: `${origin}/` });
      expect(await whoami("L")).toContain("nobody null");
      await host.closeChat("L");
      await host.closeChat("M");
    },
    60_000,
  );

  test(
    "a chat's folder the daemon removed (its workspace archived) is never made again by the last save",
    async () => {
      await call("R", "browser_navigate", { url: `${origin}/login?name=rita` });
      rmSync(join(HOME, "R"), { recursive: true, force: true });
      await host.closeChat("R");
      expect(existsSync(join(HOME, "R"))).toBe(false);
    },
    30_000,
  );

  test(
    "a local file opens in no tab, by its address nor through a page",
    async () => {
      const secret = join(HOME, "secret.txt");
      await Bun.write(secret, "what the file holds");
      for (const url of [`file://${secret}`, `view-source:file://${secret}`, "chrome://version", "data:text/html,<h1>made up</h1>"]) {
        for (const answer of [await call("w", "browser_navigate", { url }), await call("w", "browser_tabs", { action: "new", url })]) {
          expect(answer.isError).toBe(true);
          expect(textOf(answer)).toContain("web pages only");
          expect(textOf(answer)).not.toContain("what the file holds");
        }
      }
      // Refused before a tab is opened for it.
      expect(textOf(await call("w", "browser_tabs", { action: "list" })).match(/^- \d/gm)).toHaveLength(1);
      expect(textOf(await call("w", "browser_navigate", { url: `localhost:${site.port}/` }))).toContain('heading "home"');
      await host.closeChat("w");
    },
    30_000,
  );

  test(
    "a design chat's screens open in its own context with the files of its folder, and no other file with them",
    async () => {
      const folder = join(HOME, "design screens");
      const design = { ...place("design"), files: folder };
      const open = (tool: Parameters<BrowserHost["call"]>[1], args: unknown = {}) => host.call("design", tool, args, design);
      const outside = pathToFileURL(join(HOME, "outside.js")).href;
      await Bun.write(join(HOME, "outside.js"), "document.title = 'read outside'");
      await Bun.write(join(folder, "app.js"), "document.querySelector('p').textContent = 'own script'");
      await Bun.write(
        join(folder, "pay.html"),
        `<!doctype html><title>Checkout screen</title><h1>Pay now</h1><p></p><a href="${outside}">Next</a><iframe src="${outside}"></iframe><script src="app.js"></script><script src="${outside}"></script>`,
      );
      const shown = textOf(await open("browser_navigate", { url: pathToFileURL(join(folder, "pay.html")).href }));
      expect(shown).toContain('heading "Pay now"');
      expect(shown).toContain("own script");
      expect(shown).toContain("Page Title: Checkout screen");
      expect(shown).not.toContain("read outside");
      const followed = await open("browser_click", { target: /link "Next" \[ref=(\w+)\]/.exec(shown)?.[1] });
      expect(textOf(followed)).not.toContain("read outside");
      const refused = await open("browser_navigate", { url: outside });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain(folder);
      // The web too, as any chat.
      expect(textOf(await open("browser_navigate", { url: `${origin}/` }))).toContain('heading "home"');
      await host.closeChat("design");
    },
    30_000,
  );

  test(
    "a tab led elsewhere than the web is emptied before a tool shows it",
    async () => {
      let browser: Browser | undefined;
      const pool = new BrowserPool({
        launch: async (executablePath) => (browser = await chromium.launch({ executablePath, headless: true, args: ["--use-mock-keychain"] })),
      });
      const run = async (tool: string, args: unknown = {}) => pool.call("n", tool, args, { chrome: CHROME });
      await run("browser_navigate", { url: `${origin}/` });
      await Bun.write(join(HOME, "led.txt"), "what the file holds");
      for (const [tool, args] of [["browser_snapshot", {}], ["browser_evaluate", { function: "() => document.body.innerText" }], ["browser_take_screenshot", {}]] as const) {
        const page = browser!.contexts()[0]!.pages()[0]!;
        await page.goto(`file://${join(HOME, "led.txt")}`);
        const answer = await run(tool, args);
        expect(answer.isError).toBe(true);
        expect(textOf(answer)).toContain("emptied");
        expect(textOf(answer)).not.toContain("what the file holds");
        expect(page.url()).toBe("about:blank");
      }
      // The next address opens as usual.
      expect(textOf(await run("browser_navigate", { url: `${origin}/` }))).toContain('heading "home"');
      await pool.stop();
    },
    60_000,
  );

  test(
    "a screenshot at a device pixel ratio of 2 on demand, the page back at 1 afterwards, its size kept",
    async () => {
      const width = (result: BrowserResult) => {
        const image = result.content.find((item) => item.type === "image");
        return image?.type === "image" ? Buffer.from(image.data, "base64").readUInt32BE(16) : 0;
      };
      await call("r", "browser_navigate", { url: `${origin}/` });
      await call("r", "browser_resize", { width: 600, height: 400 });
      expect(width(await call("r", "browser_take_screenshot"))).toBe(600);
      expect(width(await call("r", "browser_take_screenshot", { devicePixelRatio: 2 }))).toBe(1200);
      expect(await evaluate("r", "() => [devicePixelRatio, innerWidth, innerHeight].join(' ')")).toContain("1 600 400");
      // Without a size of the agent's, the page goes back to the window's.
      await call("q", "browser_navigate", { url: `${origin}/` });
      const before = await evaluate("q", "() => [devicePixelRatio, innerWidth, innerHeight].join(' ')");
      expect(width(await call("q", "browser_take_screenshot", { devicePixelRatio: 2 }))).toBe(2 * Number(/"1 (\d+)/.exec(before)?.[1]));
      expect(await evaluate("q", "() => [devicePixelRatio, innerWidth, innerHeight].join(' ')")).toBe(before);
      await host.closeChat("r");
      await host.closeChat("q");
    },
    30_000,
  );

  test(
    "a dialog stops the page until the agent answers it",
    async () => {
      await call("d", "browser_navigate", { url: `${origin}/dialog` });
      const snapshot = textOf(await call("d", "browser_snapshot"));
      const ref = /button "Ask" \[ref=(\w+)\]/.exec(snapshot)?.[1];
      const clicked = textOf(await call("d", "browser_click", { target: ref, element: "Ask" }));
      expect(clicked).toContain('"confirm" dialog is open, saying "Sure?"');
      expect((await call("d", "browser_snapshot")).isError).toBe(true);
      expect(textOf(await call("d", "browser_handle_dialog", { accept: true }))).toContain("Page Title: yes");
    },
    30_000,
  );

  test(
    "closing a chat's session closes its context and gives its renderers back",
    async () => {
      const pid = host.pid!;
      const before = renderers(pid);
      await host.closeChat("a");
      await host.closeChat("c");
      await host.closeChat("d");
      await host.closeChat("t");
      expect(await until(() => renderers(pid) < before)).toBe(true);
      // b is untouched.
      expect(await evaluate("b", "() => location.pathname")).toContain('"/"');
    },
    30_000,
  );

  test(
    "a browser that crashed starts again, and each chat is told its pages are gone",
    async () => {
      const chrome = tree(host.pid!).find((p) => p.command.includes(CHROME!) && !p.command.includes("--type="));
      expect(chrome).toBeDefined();
      process.kill(chrome!.pid, "SIGKILL");
      await Bun.sleep(500);
      const answer = textOf(await call("b", "browser_navigate", { url: `${origin}/` }));
      expect(answer).toContain("started again");
      expect(answer).toContain("Page Title: t");
      expect(textOf(await call("b", "browser_snapshot"))).not.toContain("started again");
    },
    60_000,
  );

  test(
    "the host stops once no chat has had a context for a while, and starts again when one browses",
    async () => {
      const idle = new BrowserHost({ command: HOST_COMMAND, log: silentLogger, idleStopMs: 200 });
      await idle.call("x", "browser_navigate", { url: `${origin}/` }, place("x"));
      const pid = idle.pid!;
      expect(tree(pid).length).toBeGreaterThan(0);
      await idle.closeChat("x");
      expect(await until(() => !idle.started)).toBe(true);
      expect(await until(() => tree(pid).length === 0)).toBe(true);
      expect(textOf(await idle.call("x", "browser_navigate", { url: `${origin}/` }, place("x")))).toContain("Page Title: t");
      await idle.stop();
    },
    60_000,
  );

  test(
    "a host killed under the chats is started again at the next call, which says the pages are gone",
    async () => {
      const killed = new BrowserHost({ command: HOST_COMMAND, log: silentLogger });
      await killed.call("y", "browser_navigate", { url: `${origin}/` }, place("y"));
      const pid = killed.pid!;
      process.kill(pid, "SIGKILL");
      expect(await until(() => !killed.started)).toBe(true);
      // Its Chrome, left behind by the kill, is stopped too.
      const marked = () => Bun.spawnSync(["ps", "-A", "-o", "command="]).stdout.toString().includes(`chauffeur-browser-host=${pid} `);
      expect(await until(() => !marked())).toBe(true);
      const answer = textOf(await killed.call("y", "browser_snapshot", {}, place("y")));
      expect(answer).toContain("stopped while this chat used it");
      await killed.stop();
    },
    60_000,
  );
});
