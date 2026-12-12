// A chat's console messages and network requests, read from each page's own CDP session into
// bounded buffers. Never through Playwright's `console` and `request` events: subscribing to them
// makes Playwright keep an object (with its handles) for every event while the page lives, which
// grew the driver by hundreds of megabytes on a talkative page (docs/shared-browser-study.md).

import type { CDPSession, Frame, Page } from "playwright-core";

/** Entries kept per chat, the newest ones, for each of the console and the network. */
export const KEEP = 200;
/** Texts are cut at this length: a page may log megabytes. */
const TEXT_MAX = 2_000;
const URL_MAX = 500;
/** The console's remote objects are released every so many messages. */
const RELEASE_EVERY = 50;
/** Headers kept per request and direction, and the length of each value. */
const HEADERS_MAX = 60;
const HEADER_MAX = 500;
/**
 * Response bodies the browser keeps for this session, per page and per response: enough for
 * browser_network_request to read an API's answer, bounded on the browser's side.
 */
const BODY_BUFFER = { maxTotalBufferSize: 8 * 1024 * 1024, maxResourceBufferSize: 1024 * 1024 } as const;

/** A buffer of the newest `size` entries. */
export class Ring<T> {
  private readonly entries: T[] = [];

  constructor(private readonly size = KEEP) {}

  push(entry: T): void {
    this.entries.push(entry);
    if (this.entries.length > this.size) this.entries.splice(0, this.entries.length - this.size);
  }

  items(): readonly T[] {
    return this.entries;
  }

  get length(): number {
    return this.entries.length;
  }
}

export type ConsoleLevel = "error" | "warning" | "info" | "debug";

export interface ConsoleEntry {
  level: ConsoleLevel;
  text: string;
  /** Where it was logged: `url:line`. */
  where?: string;
}

export interface RequestEntry {
  /** Its number in the chat, from 1, as the tools show it. */
  id: number;
  method: string;
  url: string;
  /** CDP's resource type: Document, XHR, Fetch, Image, Script… */
  type: string;
  status?: number;
  statusText?: string;
  failure?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** What the request sent, cut. */
  postData?: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  endedAt?: number;
  /** Where its body can still be read: the CDP session and the browser's id of the request. */
  body?: { session: Pick<CDPSession, "send">; requestId: string };
}

const LEVELS: Record<string, ConsoleLevel> = {
  error: "error",
  assert: "error",
  warning: "warning",
  log: "info",
  info: "info",
  dir: "info",
  dirxml: "info",
  table: "info",
  trace: "info",
  debug: "debug",
  count: "debug",
  timeEnd: "debug",
};

/** A message at `level` or above. */
export function atLeast(entry: ConsoleEntry, level: ConsoleLevel): boolean {
  const rank: Record<ConsoleLevel, number> = { error: 0, warning: 1, info: 2, debug: 3 };
  return rank[entry.level] <= rank[level];
}

/** Resource types left out of `browser_network_requests` unless asked, when they loaded. */
const STATIC = new Set(["Image", "Stylesheet", "Font", "Script", "Media", "Manifest", "TextTrack"]);

export function isStatic(entry: RequestEntry): boolean {
  return STATIC.has(entry.type) && !entry.failure && (entry.status === undefined || entry.status < 400);
}

interface RemoteObject {
  type?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
}

interface CallFrame {
  url?: string;
  lineNumber?: number;
}

/** A console argument as text: its value when it has one, else what DevTools would print. */
function argText(arg: RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === "string") return String(arg.value);
  if (arg.value !== undefined) return JSON.stringify(arg.value) ?? String(arg.value);
  return arg.description ?? arg.type ?? "";
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function headers(given: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!given) return undefined;
  return Object.fromEntries(
    Object.entries(given)
      .slice(0, HEADERS_MAX)
      .map(([name, value]) => [name, cut(String(value), HEADER_MAX)]),
  );
}

function where(frame: CallFrame | undefined): string | undefined {
  return frame?.url ? `${cut(frame.url, URL_MAX)}:${(frame.lineNumber ?? 0) + 1}` : undefined;
}

/** The console and network buffers of one chat, fed by each of its pages. */
export class Capture {
  readonly console = new Ring<ConsoleEntry>();
  readonly requests = new Ring<RequestEntry>();
  /** Requests not finished yet, by CDP id (bounded too: a page may never finish some). */
  private readonly pending = new Map<string, RequestEntry>();
  private nextId = 1;

  /** Starts reading `page`'s console and network through a CDP session of its own. */
  async watch(page: Page): Promise<void> {
    await this.attach(await page.context().newCDPSession(page));
    // An iframe of another site runs in a process of its own, a target the page's session does not
    // see: each one gets a session of its own, feeding the same buffers.
    const watchFrame = (frame: Frame) => void this.watchFrame(page, frame);
    page.on("frameattached", watchFrame);
    page.on("framenavigated", watchFrame);
    page.on("framedetached", (frame) => void this.frames.get(frame)?.detach().catch(() => {}));
  }

  /** Sessions of the out-of-process iframes, by frame. */
  private readonly frames = new WeakMap<Frame, CDPSession>();

  private async watchFrame(page: Page, frame: Frame): Promise<void> {
    if (frame === page.mainFrame()) return;
    // A frame that navigated may have changed process: its old session goes, a new one is tried.
    await this.frames.get(frame)?.detach().catch(() => {});
    this.frames.delete(frame);
    let session: CDPSession;
    try {
      session = await page.context().newCDPSession(frame);
    } catch {
      // A frame of the page's own process: its requests already reach the page's session.
      return;
    }
    this.frames.set(frame, session);
    await this.attach(session).catch(() => {});
  }

  private async attach(session: CDPSession): Promise<void> {
    this.listen(session);
    await Promise.all([session.send("Runtime.enable"), session.send("Network.enable", BODY_BUFFER)]);
  }

  /** Feeds the buffers from a CDP session's events (exported for tests). */
  listen(session: Pick<CDPSession, "on" | "send">): void {
    let logged = 0;
    session.on("Runtime.consoleAPICalled", (event) => {
      const args = (event.args ?? []) as RemoteObject[];
      const text = args.map(argText).join(" ");
      // Playwright's own markers (setContent…).
      if (text.startsWith("--playwright")) return;
      this.console.push({
        level: LEVELS[event.type] ?? "info",
        text: cut(text, TEXT_MAX),
        where: where(event.stackTrace?.callFrames?.[0]),
      });
      // The arguments' remote objects stay alive in the page for this session until released.
      if (++logged % RELEASE_EVERY === 0) void session.send("Runtime.releaseObjectGroup", { objectGroup: "console" }).catch(() => {});
    });
    session.on("Runtime.exceptionThrown", (event) => {
      const details = event.exceptionDetails;
      const text = details.exception?.description ?? details.text;
      this.console.push({ level: "error", text: cut(text, TEXT_MAX), where: details.url ? `${cut(details.url, URL_MAX)}:${details.lineNumber + 1}` : undefined });
    });
    session.on("Network.requestWillBeSent", (event) => {
      // A redirect reuses the request's id: the previous hop ends with the redirect's status.
      const previous = this.pending.get(event.requestId);
      if (previous && event.redirectResponse) {
        previous.status = event.redirectResponse.status;
        previous.statusText = event.redirectResponse.statusText;
        this.pending.delete(event.requestId);
      }
      const entry: RequestEntry = {
        id: this.nextId++,
        method: event.request.method,
        url: cut(event.request.url, URL_MAX),
        type: event.type ?? "Other",
        requestHeaders: headers(event.request.headers),
        postData: event.request.postData === undefined ? undefined : cut(event.request.postData, TEXT_MAX),
        startedAt: Date.now(),
        body: { session, requestId: event.requestId },
      };
      this.requests.push(entry);
      this.pending.set(event.requestId, entry);
      if (this.pending.size > KEEP) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
      }
    });
    session.on("Network.responseReceived", (event) => {
      const entry = this.pending.get(event.requestId);
      if (!entry) return;
      entry.status = event.response.status;
      entry.statusText = event.response.statusText;
      entry.responseHeaders = headers(event.response.headers);
    });
    session.on("Network.loadingFinished", (event) => {
      const entry = this.pending.get(event.requestId);
      if (entry) entry.endedAt = Date.now();
      this.pending.delete(event.requestId);
    });
    session.on("Network.loadingFailed", (event) => {
      const entry = this.pending.get(event.requestId);
      this.pending.delete(event.requestId);
      if (entry) {
        entry.failure = event.canceled ? "canceled" : event.errorText;
        entry.endedAt = Date.now();
      }
    });
  }

  request(id: number): RequestEntry | undefined {
    return this.requests.items().find((entry) => entry.id === id);
  }
}

/** One request's detail; its body is read from the browser while the page still has it. */
export async function requestDetail(entry: RequestEntry): Promise<string> {
  const lines = [`### Request #${entry.id}`, `${entry.method} ${entry.url}`, `- Type: ${entry.type}`, `- Outcome: ${requestLine(entry).split(" => ")[1]}`];
  if (entry.endedAt) lines.push(`- Took: ${entry.endedAt - entry.startedAt} ms`);
  const block = (title: string, values: Record<string, string> | undefined) => {
    if (!values || Object.keys(values).length === 0) return;
    lines.push(`### ${title}`, ...Object.entries(values).map(([name, value]) => `- ${name}: ${value}`));
  };
  block("Request headers", entry.requestHeaders);
  if (entry.postData !== undefined) lines.push("### Request body", entry.postData);
  block("Response headers", entry.responseHeaders);
  if (entry.body && entry.status !== undefined) {
    const read = (await entry.body.session.send("Network.getResponseBody", { requestId: entry.body.requestId }).catch(() => undefined)) as
      | { body: string; base64Encoded: boolean }
      | undefined;
    if (!read) lines.push("### Response body", "(no longer kept by the browser)");
    else if (read.base64Encoded) lines.push("### Response body", `(binary, ${Math.round((read.body.length * 3) / 4)} bytes)`);
    else lines.push("### Response body", cut(read.body, 20_000));
  }
  return lines.join("\n");
}

export function consoleLine(entry: ConsoleEntry): string {
  return `[${entry.level}] ${entry.text}${entry.where ? ` @ ${entry.where}` : ""}`;
}

export function requestLine(entry: RequestEntry): string {
  const outcome = entry.failure
    ? `failed: ${entry.failure}`
    : entry.status === undefined
      ? "pending"
      : `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ""}`;
  return `#${entry.id} [${entry.method}] ${entry.url} => ${outcome}`;
}
