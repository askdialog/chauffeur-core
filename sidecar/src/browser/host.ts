// The browser host (docs/adr/shared-browser-for-agents.md): one Google Chrome, the user's own,
// shared by every chat, with one browser context per chat. It runs as a process of its own
// (`chauffeur-sidecar browser-host`), apart from the sidecar, so that a hang or a crash of the
// browser's driver never reaches the agents. The sidecar (client.ts) talks to it over stdin and
// stdout, one JSON object per line: `call` runs a chat's tool, `close` closes a chat's context.
//
// Chrome is driven over a pipe (Playwright's `--remote-debugging-pipe`): no debugging port opens
// on the machine. It is launched with the configuration that draws pages as the user's Chrome does
// (docs/shared-browser-study.md, render parity): the user's binary, no forced sRGB, no emulated
// color scheme, `navigator.webdriver` false, the user agent without `HeadlessChrome`.

import { chromium, type Browser, type BrowserContext, type CDPSession, type Dialog, type Download, type FileChooser, type Page } from "playwright-core";
import { createInterface } from "node:readline";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { addressOf, mayStay, opens } from "./address.ts";
import { snapshotChange } from "./snapshot-diff.ts";
import { Capture, atLeast, consoleLine, isStatic, requestDetail, requestLine, type ConsoleLevel } from "./capture.ts";
import { type BrowserContent, type BrowserResult, type BrowserToolName, browserError, isBrowserTool } from "./tools.ts";

/** Playwright's defaults that make Chrome differ from the user's (sRGB, updates off, automation flag). */
const IGNORED_DEFAULT_ARGS = [
  "--force-color-profile=srgb",
  "--disable-component-update",
  "--disable-background-networking",
  "--enable-automation",
];
const ARGS = ["--disable-blink-features=AutomationControlled", "--window-size=1280,800"];

/**
 * A switch Chrome ignores, naming the host that launched it: should the host die without closing
 * it (a kill), the sidecar finds the browser by it and stops it (`chromeMark`).
 */
export function chromeMark(hostPid: number): string {
  return `--chauffeur-browser-host=${hostPid}`;
}

const ACTION_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 60_000;
const SETTLE_MS = 300;
const LOAD_WAIT_MS = 5_000;
const WAIT_MAX_MS = 30_000;
/** Longest side of a screenshot, in pixels: models refuse larger images. */
const SCREENSHOT_MAX_PX = 7_900;
const RESULT_MAX = 50_000;
/** What browser_drop carries into the page, all files together. */
const DROP_MAX_BYTES = 25 * 1024 * 1024;
/** Matches browser_find describes. */
const FIND_MAX = 10;

const RESTARTED =
  "Chauffeur's browser had stopped and was started again: this chat's tabs are gone, its logins and storage are as last saved. Navigate again.";

/** A chat's own part of the browser. */
interface Chat {
  context: BrowserContext;
  /** The tab the tools act on. */
  page: Page;
  capture: Capture;
  dialog?: Dialog;
  chooser?: FileChooser;
  /** Waiters for a dialog or a file chooser, which an action races. */
  modal: Array<() => void>;
  /** Each tab's console and network capture, once attached. */
  watched: WeakMap<Page, Promise<void>>;
  /** The chat's own folder, given by the daemon. */
  dir?: string;
  /** The folder whose files it opens beside the web (`HostPlace.files`). */
  files?: string;
  /** The last snapshot of each tab the agent saw, which the next one is told against. */
  seen: WeakMap<Page, { url: string; tree: string }>;
  /** When its logins were last saved. */
  savedAt: number;
  /** Downloads not reported yet: each one's line once saved (or failed). */
  downloads: Array<Promise<string>>;
}

/** Where a chat's browser runs: the Chrome to launch and the chat's own folder. */
export interface HostPlace {
  chrome?: string;
  dir?: string;
  /** The one folder whose files the chat opens beside the web: a design chat's, for its screens. */
  files?: string;
}

/** How often a chat's logins are saved while it browses, at most. */
const SAVE_EVERY_MS = 30_000;

/** A download not done by then is reported as still running. */
const DOWNLOAD_WAIT_MS = 30_000;

export interface BrowserPoolOptions {
  /** Overridable in tests. */
  launch?: (chrome: string | undefined) => Promise<Browser>;
  log?: (message: string) => void;
}

/** The shared browser and each chat's context in it. */
export class BrowserPool {
  private browser: Promise<Browser> | undefined;
  private userAgent: string | undefined;
  private readonly chats = new Map<string, Promise<Chat>>();
  /** Chats whose context a browser crash took: told once, at their next call. */
  private readonly lost = new Set<string>();
  /** One chat's calls run one after another, as its agent sends them. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** What cancels each chat's running call. */
  private readonly running = new Map<string, AbortController>();
  private stopping = false;

  constructor(private readonly options: BrowserPoolOptions = {}) {}

  /** The chats that have a context now. */
  openChats(): string[] {
    return [...this.chats.keys()];
  }

  call(chatId: string, tool: string, args: unknown, place: HostPlace = {}): Promise<BrowserResult> {
    return this.queued(chatId, async () => {
      if (!isBrowserTool(tool)) return browserError(`Chauffeur's browser has no tool ${tool}.`);
      if (tool === "browser_close") {
        await this.close(chatId, { forget: true });
        if (place.dir) await rm(stateFile(place.dir), { force: true }).catch(() => {});
        return text("This chat's browser is closed: its tabs, cookies and storage are gone, its saved logins forgotten.");
      }
      const restarted = this.lost.delete(chatId);
      const cancel = new AbortController();
      this.running.set(chatId, cancel);
      // A cancelled call answers at once; what Playwright was doing ends on its own timeouts, and
      // the chat's next call goes on from the page as it then is.
      const cancelled = new Promise<BrowserResult>((resolve) =>
        cancel.signal.addEventListener("abort", () => resolve(browserError(`${tool} was cancelled: the user interrupted the turn.`)), { once: true }),
      );
      try {
        const work = this.chat(chatId, place).then((chat) => run(chat, tool, fields(args)));
        work.catch(() => {});
        const result = await Promise.race([work, cancelled]);
        void this.chats.get(chatId)?.then((chat) => saveState(chat, { throttled: true }), () => {});
        if (restarted) result.content.unshift({ type: "text", text: RESTARTED });
        return result;
      } catch (error) {
        return browserError(`${restarted ? `${RESTARTED}\n` : ""}${errorText(error)}`);
      } finally {
        if (this.running.get(chatId) === cancel) this.running.delete(chatId);
      }
    });
  }

  /** Cancels the chat's running call, if any. */
  cancel(chatId: string): void {
    this.running.get(chatId)?.abort();
  }

  /**
   * Closes a chat's context, giving its memory back, and removes its downloads; its logins are
   * saved for its next context, unless `forget`. Nothing when it has none.
   */
  async close(chatId: string, { forget = false } = {}): Promise<void> {
    this.lost.delete(chatId);
    const chat = this.chats.get(chatId);
    if (!chat) return;
    this.chats.delete(chatId);
    const open = await chat.catch(() => undefined);
    if (!open) return;
    if (!forget) await saveState(open);
    await open.context.close().catch(() => {});
    await removeDownloads(open);
  }

  /** Closes every context and the browser. */
  async stop(): Promise<void> {
    this.stopping = true;
    const browser = this.browser;
    this.browser = undefined;
    const chats = [...this.chats.values()];
    this.chats.clear();
    for (const chat of chats) await chat.then((open) => saveState(open), () => {});
    await browser?.then((b) => b.close()).catch(() => {});
    for (const chat of chats) await chat.then(removeDownloads, () => {});
  }

  private queued<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(chatId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => {});
    this.queues.set(chatId, settled);
    void settled.then(() => {
      if (this.queues.get(chatId) === settled) this.queues.delete(chatId);
    });
    return next;
  }

  private chat(chatId: string, place: HostPlace): Promise<Chat> {
    let chat = this.chats.get(chatId);
    if (!chat) {
      chat = this.openChat(place);
      this.chats.set(chatId, chat);
      chat.catch(() => {
        if (this.chats.get(chatId) === chat) this.chats.delete(chatId);
      });
    }
    return chat;
  }

  private async openChat(place: HostPlace): Promise<Chat> {
    const browser = await this.launched(place.chrome);
    // No emulation that would draw pages otherwise than the user's Chrome: the window's size, the
    // system's color scheme, motion and contrast.
    const context = await browser.newContext({
      viewport: null,
      colorScheme: null,
      reducedMotion: null,
      forcedColors: null,
      contrast: null,
      userAgent: this.userAgent,
      // The chat's logins of its earlier sessions, kept in its workspace's folder.
      storageState: place.dir ? await savedState(place.dir) : undefined,
    });
    const capture = new Capture();
    // `page` is set by the first tab, opened below: the `page` event sets it as it opens.
    const chat = { context, capture, modal: [], watched: new WeakMap(), seen: new WeakMap(), dir: place.dir, files: place.files, downloads: [], savedAt: Date.now() } as Omit<Chat, "page"> as Chat;
    const adopt = async (page: Page) => {
      page.on("dialog", (dialog) => {
        chat.dialog = dialog;
        notify(chat);
      });
      page.on("download", (download) => void chat.downloads.push(save(chat, download)));
      page.on("filechooser", (chooser) => {
        chat.chooser = chooser;
        notify(chat);
      });
      page.on("close", () => {
        if (chat.page !== page) return;
        const pages = context.pages();
        if (pages.length > 0) chat.page = pages[pages.length - 1]!;
      });
      await capture.watch(page).catch((error: unknown) => this.options.log?.(`could not watch a page's console: ${errorText(error)}`));
    };
    // Chrome lets a local page load any other local file: a chat that opens some gets no others.
    // Only that chat's requests pay for the look.
    if (place.files) {
      await context.route(
        (url) => url.protocol === "file:",
        (route) => (opens(new URL(route.request().url()), place.files) ? route.continue() : route.abort("blockedbyclient")),
      );
    }
    // A page the site opens (a popup, `target=_blank`) becomes the current tab, as in a browser.
    context.on("page", (page) => {
      chat.page = page;
      chat.watched.set(page, adopt(page));
    });
    chat.page = await context.newPage();
    // The first tab's console and network are read before its first navigation.
    await chat.watched.get(chat.page);
    return chat;
  }

  private launched(chrome: string | undefined): Promise<Browser> {
    if (this.browser) return this.browser;
    const launching = (this.options.launch ?? launchChrome)(chrome).then(async (browser) => {
      browser.on("disconnected", () => {
        if (this.stopping || this.browser !== launching) return;
        this.options.log?.("the browser stopped: every chat's pages are gone");
        this.browser = undefined;
        for (const chatId of this.chats.keys()) this.lost.add(chatId);
        this.chats.clear();
      });
      this.userAgent = await headedUserAgent(browser);
      return browser;
    });
    this.browser = launching;
    launching.catch(() => {
      if (this.browser === launching) this.browser = undefined;
    });
    return launching;
  }
}

function launchChrome(chrome: string | undefined): Promise<Browser> {
  return chromium.launch({
    executablePath: chrome,
    headless: true,
    ignoreDefaultArgs: IGNORED_DEFAULT_ARGS,
    args: [...ARGS, chromeMark(process.pid)],
    // Pages of any site run in Chrome's renderer sandbox, as in the user's own Chrome.
    chromiumSandbox: process.platform === "darwin",
  });
}

/** The browser's user agent as a headed Chrome gives it; the brands' metadata stays the browser's own. */
async function headedUserAgent(browser: Browser): Promise<string | undefined> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { userAgent } = await session.send("Browser.getVersion");
    return userAgent.replace("HeadlessChrome/", "Chrome/");
  } finally {
    await session.detach().catch(() => {});
  }
}

/** Saves a download into the chat's folder, under a name no other download of the chat took. */
async function save(chat: Chat, download: Download): Promise<string> {
  const name = download.suggestedFilename() || "download";
  if (!chat.dir) {
    await download.cancel().catch(() => {});
    return `- ${name}: not saved, this chat has no folder for downloads.`;
  }
  try {
    const path = await freePath(downloadsDir(chat.dir), name);
    await download.saveAs(path);
    await download.delete().catch(() => {});
    return `- ${name} saved to ${path}`;
  } catch (error) {
    return `- ${name}: the download failed (${errorText(error)})`;
  }
}

function stateFile(dir: string): string {
  return join(dir, "state.json");
}

/** The logins a chat saved, when it saved any that still read. */
async function savedState(dir: string): Promise<string | undefined> {
  const path = stateFile(dir);
  try {
    JSON.parse(await readFile(path, "utf8"));
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Saves a chat's cookies and storage in its folder, the user's alone, replaced whole; `throttled`
 * skips it when it was saved a short while ago.
 */
async function saveState(chat: Chat, { throttled = false } = {}): Promise<void> {
  if (!chat.dir || (throttled && Date.now() - chat.savedAt < SAVE_EVERY_MS)) return;
  chat.savedAt = Date.now();
  try {
    const state = await chat.context.storageState();
    const path = stateFile(chat.dir);
    // Never made again here: the daemon makes the folder, and removes it at archive.
    await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  } catch {
    // A context closing under the save, or a folder the daemon removed: the last save stands.
  }
}

function downloadsDir(dir: string): string {
  return join(dir, "downloads");
}

/** A path for `name` in `dir`, made when missing, `name (2).ext` and on when taken. */
async function freePath(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const safe = basename(name).replace(/[\\/\0]/g, "_") || "download";
  const ext = extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? safe : `${stem} (${n})${ext}`);
    if (!(await Bun.file(path).exists())) return path;
  }
}

async function removeDownloads(chat: Chat): Promise<void> {
  if (chat.dir) await rm(downloadsDir(chat.dir), { recursive: true, force: true }).catch(() => {});
}

/** The downloads finished since the last report, waited for a while. */
async function downloadsReport(chat: Chat): Promise<string> {
  if (chat.downloads.length === 0) return "";
  const pending = chat.downloads.splice(0);
  const late = "- a download still runs: its path comes with a later snapshot.";
  const lines = await Promise.all(
    pending.map((line) => Promise.race([line, Bun.sleep(DOWNLOAD_WAIT_MS).then(() => (chat.downloads.push(line), late))])),
  );
  return `### Downloads\n${[...new Set(lines)].join("\n")}`;
}

function notify(chat: Chat): void {
  const waiters = chat.modal.splice(0);
  for (const waiter of waiters) waiter();
}

function fields(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const bool = (value: unknown): boolean => value === true;

function text(value: string): BrowserResult {
  return { content: [{ type: "text", text: value }] };
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright's call logs repeat the step; the first lines say what failed.
  return message.split("\nCall log:")[0]!.slice(0, 2_000);
}

/** Tools that still run while a dialog blocks the page. */
const UNDER_DIALOG = new Set<BrowserToolName>([
  "browser_handle_dialog",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_tabs",
]);

/** Tools that do not show the current tab's page. */
const OPENS_ANOTHER = new Set<BrowserToolName>(["browser_navigate", "browser_tabs"]);

async function run(chat: Chat, tool: BrowserToolName, args: Record<string, unknown>): Promise<BrowserResult> {
  if (chat.dialog && !UNDER_DIALOG.has(tool)) {
    return browserError(`${modalState(chat)}\nHandle it with browser_handle_dialog before using ${tool}.`);
  }
  const strayed = await leave(chat);
  if (strayed && !OPENS_ANOTHER.has(tool)) return browserError(strayed);
  const page = chat.page;
  const target = () => {
    const ref = str(args.target);
    if (!ref) throw new Error("Give the element's ref in `target`, from the page snapshot.");
    return page.locator(`aria-ref=${ref}`);
  };
  switch (tool) {
    case "browser_navigate": {
      const url = str(args.url);
      if (!url) return browserError("Give the URL to open in `url`.");
      const address = toOpen(chat, url);
      await act(chat, () => page.goto(address, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }));
      return snapshot(chat);
    }
    case "browser_navigate_back":
      await act(chat, () => page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }));
      return snapshot(chat);
    case "browser_snapshot":
      return snapshot(chat, { full: true });
    case "browser_click": {
      const locator = target();
      const options = {
        button: str(args.button) as "left" | "right" | "middle" | undefined,
        modifiers: Array.isArray(args.modifiers) ? (args.modifiers as Array<"Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift">) : undefined,
        timeout: ACTION_TIMEOUT_MS,
      };
      await act(chat, () => (bool(args.doubleClick) ? locator.dblclick(options) : locator.click(options)));
      return snapshot(chat);
    }
    case "browser_type": {
      const locator = target();
      const value = str(args.text) ?? "";
      await act(chat, async () => {
        if (bool(args.slowly)) await locator.pressSequentially(value, { timeout: ACTION_TIMEOUT_MS });
        else await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
        if (bool(args.submit)) await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS });
      });
      return snapshot(chat);
    }
    case "browser_fill_form": {
      const list = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
      if (list.length === 0) return browserError("Give the fields to fill in `fields`.");
      await act(chat, async () => {
        for (const field of list) {
          const ref = str(field.target);
          if (!ref) throw new Error("Each field needs its element's ref in `target`.");
          const locator = page.locator(`aria-ref=${ref}`);
          const value = str(field.value) ?? "";
          if (field.type === "checkbox" || field.type === "radio") await locator.setChecked(value === "true", { timeout: ACTION_TIMEOUT_MS });
          else if (field.type === "combobox") await locator.selectOption({ label: value }, { timeout: ACTION_TIMEOUT_MS });
          else await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
        }
      });
      return snapshot(chat);
    }
    case "browser_press_key": {
      const key = str(args.key);
      if (!key) return browserError("Give the key to press in `key`.");
      await act(chat, () => page.keyboard.press(key));
      return snapshot(chat);
    }
    case "browser_select_option": {
      const locator = target();
      const values = Array.isArray(args.values) ? args.values.filter((v): v is string => typeof v === "string") : [];
      await act(chat, () => locator.selectOption(values, { timeout: ACTION_TIMEOUT_MS }));
      return snapshot(chat);
    }
    case "browser_hover": {
      const locator = target();
      await act(chat, () => locator.hover({ timeout: ACTION_TIMEOUT_MS }));
      return snapshot(chat);
    }
    case "browser_wait_for": {
      if (typeof args.time === "number") await page.waitForTimeout(Math.min(Math.max(args.time, 0) * 1000, WAIT_MAX_MS));
      const shown = str(args.text);
      const gone = str(args.textGone);
      if (shown) await page.getByText(shown).first().waitFor({ state: "visible", timeout: WAIT_MAX_MS });
      if (gone) await page.getByText(gone).first().waitFor({ state: "hidden", timeout: WAIT_MAX_MS });
      return snapshot(chat);
    }
    case "browser_take_screenshot":
      return screenshot(chat, args);
    case "browser_evaluate": {
      const source = str(args.function);
      if (!source) return browserError("Give the function to run in `function`.");
      // Playwright sends a function's source to the page as `String(fn)`: a function whose
      // `toString` is the agent's source runs that source in the page's main world, never here.
      const fn = Object.assign(() => undefined, { toString: () => source });
      const value: unknown = await (str(args.target) ? target().evaluate(fn) : page.evaluate(fn));
      return text(`### Result\n${limit(JSON.stringify(value, null, 2) ?? "undefined")}`);
    }
    case "browser_console_messages": {
      const level = (str(args.level) ?? "info") as ConsoleLevel;
      const lines = chat.capture.console.items().filter((entry) => atLeast(entry, level)).map(consoleLine);
      return text(lines.length > 0 ? limit(lines.join("\n")) : "No console messages.");
    }
    case "browser_network_requests": {
      const lines = chat.capture.requests
        .items()
        .filter((entry) => bool(args.includeStatic) || !isStatic(entry))
        .map(requestLine);
      return text(lines.length > 0 ? limit(lines.join("\n")) : "No network requests.");
    }
    case "browser_network_request": {
      const entry = typeof args.id === "number" ? chat.capture.request(args.id) : undefined;
      if (!entry) return browserError("No such request among the latest 200: browser_network_requests lists them with their numbers.");
      return text(limit(await requestDetail(entry)));
    }
    case "browser_drag": {
      const from = str(args.startTarget);
      const to = str(args.endTarget);
      if (!from || !to) return browserError("Give the refs of the element to drag in `startTarget` and of where to drop it in `endTarget`.");
      await act(chat, () => page.locator(`aria-ref=${from}`).dragTo(page.locator(`aria-ref=${to}`), { timeout: ACTION_TIMEOUT_MS }));
      return snapshot(chat);
    }
    case "browser_drop": {
      const locator = target();
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
      if (paths.length === 0) return browserError("Give the files to drop in `paths`.");
      const files = await dropped(paths);
      await act(chat, async () => {
        // The files' bytes go to the page as a DataTransfer, dropped as a drag from the desktop
        // would drop them; the function is sent as its source (see browser_evaluate).
        const drop = Object.assign(() => undefined, {
          toString: () =>
            "(element, files) => { const t = new DataTransfer(); for (const f of files) t.items.add(new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.type })); for (const type of ['dragenter', 'dragover', 'drop']) element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: t })); }",
        });
        await locator.evaluate(drop, files, { timeout: ACTION_TIMEOUT_MS });
      });
      return snapshot(chat);
    }
    case "browser_resize": {
      const width = typeof args.width === "number" ? args.width : undefined;
      const height = typeof args.height === "number" ? args.height : undefined;
      if (!width || !height) return browserError("Give the viewport's `width` and `height`.");
      await page.setViewportSize({ width, height });
      return text(`The viewport of ${page.url()} is now ${width} × ${height}.`);
    }
    case "browser_emulate_media": {
      const keys = ["media", "colorScheme", "reducedMotion", "forcedColors", "contrast"] as const;
      const given = Object.fromEntries(keys.filter((key) => key in args).map((key) => [key, args[key] ?? null]));
      if (Object.keys(given).length === 0) return browserError(`Give at least one of ${keys.join(", ")}.`);
      await page.emulateMedia(given as Parameters<Page["emulateMedia"]>[0]);
      return text(`Emulated on this tab: ${Object.entries(given).map(([key, value]) => `${key} ${value ?? "as the system"}`).join(", ")}.`);
    }
    case "browser_find":
      return find(chat, args);
    case "browser_pdf_save": {
      if (!chat.dir) return browserError("This chat has no folder to save a PDF in.");
      const wanted = str(args.filename) ?? `${(await page.title().catch(() => "")) || "page"}.pdf`;
      const path = await freePath(downloadsDir(chat.dir), wanted.endsWith(".pdf") ? wanted : `${wanted}.pdf`);
      await page.pdf({ path, printBackground: true });
      return text(`The page ${page.url()} is saved as a PDF to ${path}.`);
    }
    case "browser_tabs":
      return tabs(chat, args);
    case "browser_file_upload": {
      const chooser = chat.chooser;
      if (!chooser) return browserError("No file chooser is open: click the page's file input first.");
      chat.chooser = undefined;
      const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
      await act(chat, () => chooser.setFiles(paths));
      return snapshot(chat);
    }
    case "browser_handle_dialog": {
      const dialog = chat.dialog;
      if (!dialog) return browserError("No dialog is open.");
      chat.dialog = undefined;
      await act(chat, () => (bool(args.accept) ? dialog.accept(str(args.promptText)) : dialog.dismiss()));
      return snapshot(chat);
    }
    case "browser_close":
      return browserError("browser_close is handled by the pool.");
  }
}

/**
 * Runs an action, then lets the page settle. A dialog or a file chooser the action opens ends the
 * wait at once: the page waits on the agent, which learns of it from the snapshot.
 */
async function act(chat: Chat, action: () => Promise<unknown>): Promise<void> {
  const modal = new Promise<"modal">((resolve) => chat.modal.push(() => resolve("modal")));
  const work = action();
  work.catch(() => {});
  const outcome = await Promise.race([work, modal]);
  if (outcome === "modal") return;
  await chat.page.waitForLoadState("load", { timeout: LOAD_WAIT_MS }).catch(() => {});
  await chat.page.waitForTimeout(SETTLE_MS).catch(() => {});
}

/** The address the agent gave, as the browser takes it. Throws on one this chat's browser does not open. */
function toOpen(chat: Chat, given: string): string {
  const address = addressOf(given);
  if (address && opens(address, chat.files)) return address.href;
  const instead = chat.files
    ? `web pages and the files of ${chat.files} only`
    : "web pages only (http and https, a local server's included)";
  throw new Error(`This browser opens ${instead}, not ${given}. Read a local file with your own tools, or serve it over http and open that address.`);
}

/**
 * Empties the current tab when a page led it where the chat's browser does not go (a redirect, a
 * script, a popup), and says so: no tool shows what is there.
 */
async function leave(chat: Chat): Promise<string | undefined> {
  const url = chat.page.url();
  // A dialog holds the page where it is until it is answered.
  if (chat.dialog || mayStay(url, chat.files)) return undefined;
  await chat.page.goto("about:blank");
  return `The page led this tab to ${url}, which this browser does not open: the tab was emptied. Navigate again.`;
}

function limit(value: string): string {
  return value.length > RESULT_MAX ? `${value.slice(0, RESULT_MAX)}\n… (cut at ${RESULT_MAX} characters)` : value;
}

function modalState(chat: Chat): string {
  const lines: string[] = [];
  if (chat.dialog) lines.push(`- A "${chat.dialog.type()}" dialog is open, saying "${chat.dialog.message()}": answer it with browser_handle_dialog.`);
  if (chat.chooser) lines.push("- A file chooser is open: choose its files with browser_file_upload.");
  return lines.length > 0 ? `### Modal state\n${lines.join("\n")}` : "";
}

/**
 * The page's state after a tool: its snapshot, or only what changed in it since the snapshot of
 * this tab the agent last saw when that is shorter (`full` asks for the whole, as browser_snapshot does).
 */
async function snapshot(chat: Chat, { full = false } = {}): Promise<BrowserResult> {
  const strayed = await leave(chat);
  if (strayed) return browserError(strayed);
  const page = chat.page;
  const parts = [`### Page\n- Page URL: ${page.url()}`];
  const modal = modalState(chat);
  // A dialog blocks the page's scripts: neither its title nor its snapshot can be read.
  if (chat.dialog) return text(`${parts[0]}\n${modal}`);
  parts[0] += `\n- Page Title: ${await page.title().catch(() => "")}`;
  const pages = chat.context.pages();
  if (pages.length > 1) parts[0] += `\n- Tabs: ${pages.length} (this one is ${pages.indexOf(page)}; see browser_tabs)`;
  if (modal) parts.push(modal);
  const downloads = await downloadsReport(chat);
  if (downloads) parts.push(downloads);
  let tree: string;
  try {
    tree = await page.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS });
  } catch (error) {
    chat.seen.delete(page);
    parts.push(`### Snapshot\n(no snapshot: ${errorText(error)})`);
    return text(parts.join("\n"));
  }
  const last = chat.seen.get(page);
  chat.seen.set(page, { url: page.url(), tree });
  const change = !full && last?.url === page.url() ? snapshotChange(last.tree, tree) : undefined;
  if (change) parts.push(`### Snapshot\n\`\`\`yaml\n${change}\n\`\`\`\n(browser_snapshot gives the whole)`);
  else parts.push(`### Snapshot\n\`\`\`yaml\n${tree}\n\`\`\``);
  return text(parts.join("\n"));
}

async function screenshot(chat: Chat, args: Record<string, unknown>): Promise<BrowserResult> {
  if (args.devicePixelRatio === 2) return doubleScaleScreenshot(chat, args);
  const type = args.type === "jpeg" ? "jpeg" : "png";
  const scale = args.scale === "device" ? "device" : "css";
  const options = { type, scale, timeout: ACTION_TIMEOUT_MS * 2, ...(type === "jpeg" ? { quality: 80 } : {}) } as const;
  const ref = str(args.target);
  let data: Buffer;
  if (ref) {
    data = await chat.page.locator(`aria-ref=${ref}`).screenshot(options);
  } else if (bool(args.fullPage)) {
    // A string, run in the page: the sidecar is compiled without the DOM's types.
    const size = await chat.page.evaluate<{ width: number; height: number }>(
      "({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })",
    );
    const clip = { x: 0, y: 0, width: Math.min(size.width, SCREENSHOT_MAX_PX), height: Math.min(size.height, SCREENSHOT_MAX_PX) };
    data = await chat.page.screenshot({ ...options, fullPage: true, clip });
  } else {
    data = await chat.page.screenshot(options);
  }
  const content: BrowserContent[] = [
    { type: "text", text: `Screenshot of ${ref ? `${str(args.element) ?? ref} on ` : ""}${chat.page.url()}` },
    { type: "image", mimeType: type === "png" ? "image/png" : "image/jpeg", data: data.toString("base64") },
  ];
  return { content };
}

/** The files browser_drop carries, read here: their names, types and bytes. */
async function dropped(paths: string[]): Promise<Array<{ name: string; type: string; data: string }>> {
  let total = 0;
  for (const path of paths) total += (await stat(path)).size;
  if (total > DROP_MAX_BYTES) throw new Error(`These files weigh ${Math.round(total / 1048576)} MB: browser_drop carries ${DROP_MAX_BYTES / 1048576} MB at most.`);
  return Promise.all(
    paths.map(async (path) => ({ name: basename(path), type: Bun.file(path).type, data: (await readFile(path)).toString("base64") })),
  );
}

async function find(chat: Chat, args: Record<string, unknown>): Promise<BrowserResult> {
  const role = str(args.role);
  const wanted = str(role ? args.name : args.text);
  const exact = bool(args.exact);
  if (!role && !wanted) return browserError("Give a `role` (and maybe a `name`), or a `text`.");
  const locator = role
    ? chat.page.getByRole(role as Parameters<Page["getByRole"]>[0], wanted === undefined ? {} : { name: wanted, exact })
    : chat.page.getByText(wanted ?? "", { exact });
  // The page's snapshot gives the refs the matches' own snapshots name.
  await chat.page.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS });
  const count = await locator.count();
  if (count === 0) return text("No element matches.");
  const shown = Math.min(count, FIND_MAX);
  const parts = await Promise.all(
    Array.from({ length: shown }, async (_, i) => {
      const tree = await locator.nth(i).ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS }).catch((error: unknown) => `(no snapshot: ${errorText(error)})`);
      return `### Match ${i + 1}\n\`\`\`yaml\n${tree}\n\`\`\``;
    }),
  );
  const more = count > shown ? `\n${count - shown} more match: narrow the search.` : "";
  return text(limit(`${count} element${count > 1 ? "s" : ""} match.\n${parts.join("\n")}${more}`));
}

const scaleSessions = new WeakMap<Page, Promise<CDPSession>>();

/** The CDP session of a page's captures at DPR 2, attached once and closed with the page. */
function scaleSession(page: Page): Promise<CDPSession> {
  let session = scaleSessions.get(page);
  if (!session) {
    session = page.context().newCDPSession(page);
    session.catch(() => scaleSessions.delete(page));
    scaleSessions.set(page, session);
  }
  return session;
}

/**
 * A capture at a device pixel ratio of 2, as on a Retina display, the page then back to how the
 * browser runs (DPR 1, to spare the renderers' memory). The override lives on a CDP session of its
 * own, which also takes the capture: Playwright's would not see it. A size the agent set stays.
 */
async function doubleScaleScreenshot(chat: Chat, args: Record<string, unknown>): Promise<BrowserResult> {
  const page = chat.page;
  const format = args.type === "jpeg" ? "jpeg" : "png";
  const view = page.viewportSize() ?? (await page.evaluate<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })"));
  const ref = str(args.target);
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  if (ref) {
    const box = await page.locator(`aria-ref=${ref}`).boundingBox({ timeout: ACTION_TIMEOUT_MS });
    if (!box) return browserError("That element is not visible: it has nothing to capture.");
    clip = { ...box, scale: 1 };
  } else if (bool(args.fullPage)) {
    const size = await page.evaluate<{ width: number; height: number }>(
      "({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })",
    );
    // Half the longest side models take: the image is twice as large.
    const max = SCREENSHOT_MAX_PX / 2;
    clip = { x: 0, y: 0, width: Math.min(size.width, max), height: Math.min(size.height, max), scale: 1 };
  }
  const session = await scaleSession(page);
  let data: string;
  try {
    await session.send("Emulation.setDeviceMetricsOverride", { width: view.width, height: view.height, deviceScaleFactor: 2, mobile: false });
    ({ data } = await session.send("Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality: 80 } : {}),
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    }));
  } finally {
    // Playwright caches the last metrics and can skip a resize to the same size. Restore them
    // on the capture session and keep it attached: detaching can reset the page's emulation.
    const set = page.viewportSize();
    if (set) {
      await session.send("Emulation.setDeviceMetricsOverride", {
        ...set, screenWidth: set.width, screenHeight: set.height, deviceScaleFactor: 1, mobile: false,
      });
    } else {
      await session.send("Emulation.clearDeviceMetricsOverride");
    }
  }
  return {
    content: [
      { type: "text", text: `Screenshot at a device pixel ratio of 2 of ${ref ? `${str(args.element) ?? ref} on ` : ""}${page.url()}` },
      { type: "image", mimeType: format === "png" ? "image/png" : "image/jpeg", data },
    ],
  };
}

async function tabs(chat: Chat, args: Record<string, unknown>): Promise<BrowserResult> {
  const pages = chat.context.pages();
  const index = typeof args.index === "number" ? args.index : undefined;
  const pick = (i: number | undefined) => {
    const page = i === undefined ? undefined : pages[i];
    if (!page) throw new Error(`There is no tab ${i}: browser_tabs with action list gives them.`);
    return page;
  };
  switch (args.action) {
    case "new": {
      const url = str(args.url);
      const address = url && toOpen(chat, url);
      const page = await chat.context.newPage();
      chat.page = page;
      await chat.watched.get(page);
      if (address) await act(chat, () => page.goto(address, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }));
      return snapshot(chat);
    }
    case "select":
      chat.page = pick(index);
      await chat.page.bringToFront();
      return snapshot(chat);
    case "close": {
      const page = index === undefined ? chat.page : pick(index);
      // The chat always keeps a tab: its last one is emptied rather than closed.
      if (pages.length === 1) await page.goto("about:blank");
      else await page.close();
      return listTabs(chat);
    }
    default:
      return listTabs(chat);
  }
}

async function listTabs(chat: Chat): Promise<BrowserResult> {
  const pages = chat.context.pages();
  const lines = await Promise.all(
    pages.map(async (page, i) => `- ${i}:${page === chat.page ? " (current)" : ""} [${await page.title().catch(() => "")}](${page.url()})`),
  );
  return text(`### Tabs\n${lines.join("\n")}`);
}

interface HostRequest {
  id: number;
  method: "call" | "close" | "cancel" | "chats";
  params?: { chat?: string; tool?: string; args?: unknown } & HostPlace;
}

/**
 * `chauffeur-sidecar browser-host`: answers the sidecar's requests on stdin until it closes, then
 * closes the browser and exits.
 */
export async function runBrowserHost(): Promise<void> {
  const log = (message: string) => process.stderr.write(`${message}\n`);
  // Nothing but protocol lines may reach stdout, whatever a dependency prints.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  const pool = new BrowserPool({ log });
  const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const lines = createInterface({ input: process.stdin });
  const stop = async () => {
    await pool.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  lines.on("line", (line) => {
    let request: HostRequest;
    try {
      request = JSON.parse(line) as HostRequest;
    } catch {
      log("the browser host got a line that is not JSON");
      return;
    }
    const { chat = "", tool = "", args, chrome, dir, files } = request.params ?? {};
    const answer =
      request.method === "call"
        ? pool.call(chat, tool, args, { chrome, dir, files })
        : request.method === "close"
          ? pool.close(chat).then(() => null)
          : request.method === "cancel"
            ? Promise.resolve(pool.cancel(chat)).then(() => null)
          : Promise.resolve(pool.openChats());
    answer.then(
      (result) => write({ id: request.id, result }),
      (error: unknown) => write({ id: request.id, error: { message: errorText(error) } }),
    );
  });
  await new Promise<void>((resolve) => lines.once("close", resolve));
  await stop();
}
