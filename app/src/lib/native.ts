// Native concerns, through Tauri when the UI runs in the app and through browser fallbacks when it
// runs in a plain browser during development. Everything else goes to the daemon over WebSocket.

import type { ShortcutId } from "@chauffeur/protocol";
import { browserConnection, inBrowserOffice } from "./browserOffice";
import { bannerEnabled, type BannerCategory, type BannerTarget } from "./desktopNotifications";
import type { FileDrop } from "./fileDrops";
import type { SnapshotRequest } from "./screenSnapshots";
import { type ConnectionInfo, errorMessage } from "./rpc";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    /** Injected by the Vite dev server (see vite.config.ts). */
    __CHAUFFEUR_DEV_CONNECTION__?: ConnectionInfo;
  }
}

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Where the daemon listens. The Tauri shell starts the daemon when it is not running. */
export async function resolveConnection(): Promise<ConnectionInfo> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ConnectionInfo>("daemon_connection");
  }
  if (inBrowserOffice) return browserConnection();
  // The dev server reads $CHAUFFEUR_HOME afresh on every call (the daemon may have restarted on
  // another port); the connection injected into the page is only a fallback for when the dev
  // server itself is gone.
  let response: Response;
  try {
    response = await fetch("/__chauffeur/connection", { cache: "no-store" });
  } catch (error) {
    if (window.__CHAUFFEUR_DEV_CONNECTION__) return window.__CHAUFFEUR_DEV_CONNECTION__;
    throw error;
  }
  const body = (await response.json().catch(() => ({}))) as ConnectionInfo & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

/** Zooms the whole page: the web view's own zoom in the app, CSS zoom in a plain browser. */
export async function setAppZoom(scale: number): Promise<void> {
  if (isTauri) {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(scale);
  } else {
    document.documentElement.style.zoom = scale === 1 ? "" : String(scale);
  }
}

/** Only the Linux app has a tray icon: macOS says what needs the user with the Dock's badge. */
const hasTray = isTauri && /Linux/.test(navigator.platform || navigator.userAgent);

/** Tells the tray icon how many workspaces need the user. The Linux app only; never throws. */
export async function setTrayAttention(count: number): Promise<void> {
  if (!hasTray) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_attention", { count }).catch((error: unknown) => console.warn("tray update failed", error));
}

export function windowFocused(): boolean {
  return typeof document !== "undefined" && document.hasFocus() && document.visibilityState === "visible";
}

let permission: Promise<boolean> | null = null;

async function notificationsAllowed(): Promise<boolean> {
  if (isTauri) {
    const api = await import("@tauri-apps/plugin-notification");
    if (await api.isPermissionGranted()) return true;
    return (await api.requestPermission()) === "granted";
  }
  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

export const macDesktop = isTauri && /Mac/.test(navigator.platform || navigator.userAgent);

export async function setDockLabel(label?: string) {
  if (!macDesktop) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().setBadgeLabel(label);
}

/** Whether the Mac writes 23:10 rather than 11:10 PM; null elsewhere, and when it could not say. */
export async function twentyFourHourClock(): Promise<boolean | null> {
  if (!macDesktop) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("twenty_four_hour_clock").catch((error: unknown) => {
    console.warn("could not read how this Mac writes hours", error);
    return null;
  });
}

/** Why the microphone closed by itself; `hidden` once the user no longer sees its window or, on Linux, writes in another. */
export type Ending = "too_long" | "microphone_gone" | "hidden";
/** What the shell tells while it records: how loud it is, from 0 to 1, or that it is over (src-tauri/src/recording.rs). */
export type Heard = { level: number } | { over: Ending };
/** Why the microphone did not open; `given_up` when it was no longer wanted once it could. */
export type Refusal = { why: "denied" } | { why: "no_microphone" } | { why: "given_up" } | { why: "failed"; detail: string };

const isRefusal = (error: unknown): error is Refusal => typeof error === "object" && error !== null && "why" in error;

/** Opens the microphone, for the one recording there is at a time; null once it hears, for `onHeard` to follow. */
export async function startRecording(onHeard: (heard: Heard) => void): Promise<Refusal | null> {
  const { Channel, invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("start_recording", { heard: new Channel<Heard>(onHeard) });
    return null;
  } catch (error) {
    return isRefusal(error) ? error : { why: "failed", detail: errorMessage(error) };
  }
}

/** What was said from a point on, counted in samples at 16 kHz, as `dictation.preview` takes it. The microphone goes on. */
export async function readRecording(from: number): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("read_recording", { from });
}

/** Closes the microphone and gives what it heard, as `dictation.transcribe` takes it. */
export async function stopRecording(): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("stop_recording");
}

/** Closes the microphone, one still opening included, and forgets what it heard. */
export async function cancelRecording(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("cancel_recording");
}

/** System Settings, on who may hear the microphone. */
export async function openMicrophoneSettings(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_microphone_settings");
}

/** Listen before draining a click that launched the app. */
export async function listenForBanners(open: (target: BannerTarget) => Promise<void>) {
  if (!macDesktop) return;
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  async function take() {
    try {
      const id = await invoke<string | null>("take_banner_target");
      if (id?.startsWith("{")) await open(JSON.parse(id));
    } catch (error) {
      console.warn("could not open notification", error);
    }
  }
  await listen("banner-click", take);
  await take();
}

/** Where macOS stands on Chauffeur's banners: `hidden` is allowed, but kept off the desktop. */
export type BannerPermission = "unasked" | "denied" | "hidden" | "allowed";

/** Null anywhere but in the installed Mac app. `ask` has macOS put its question first, which it does once. */
export async function bannerPermission(ask = false): Promise<BannerPermission | null> {
  if (!macDesktop) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<BannerPermission | null>("banner_permission", { ask });
}

/** System Settings, on Chauffeur's own notifications. */
export async function openBannerSettings(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_banner_settings");
}

/** `subtitle` is a line of its own on a Mac, the start of the text elsewhere. */
export async function sendBanner(title: string, body: string, target?: BannerTarget, subtitle?: string) {
  if (macDesktop) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("send_banner", { title, subtitle, body, target: target ? JSON.stringify(target) : crypto.randomUUID() });
    return;
  }
  if (subtitle) body = `${subtitle}: ${body}`;
  permission ??= notificationsAllowed();
  if (!(await permission)) throw new Error("Allow notifications in system settings.");
  if (isTauri) {
    const api = await import("@tauri-apps/plugin-notification");
    api.sendNotification({ title, body });
  } else {
    new Notification(title, { body });
  }
}

export async function notify(title: string, body: string, target?: BannerTarget, category?: BannerCategory, subtitle?: string) {
  if (!bannerEnabled(category)) return;
  try {
    await sendBanner(title, body, target, subtitle);
  } catch (error) {
    console.warn("notification failed", error);
  }
}

/** The macOS app's menu: the keys of its items follow the user's (see src-tauri/src/menu.rs). */
const menuKeys: { bindings: Partial<Record<ShortcutId, string>>; recording: boolean; terminal: boolean; member: boolean } = {
  bindings: {},
  recording: false,
  terminal: false,
  member: false,
};

/**
 * Gives the macOS menu's items the keys in force: the user's `bindings`, or none while Settings ›
 * Keyboard is `recording` keys (the menu would take them first); New Terminal and Close Terminal
 * instead of New Chat and Close Chat while the Terminal view is the one in use (`terminal`); the
 * Office and Connect Phone… items for a `member` only. Never throws.
 */
export function setMenuKeys(change: Partial<typeof menuKeys>): void {
  Object.assign(menuKeys, change);
  if (!macDesktop) return;
  const { bindings, recording, terminal, member } = menuKeys;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("set_menu_keys", { bindings, recording, terminal, member }))
    .catch((error: unknown) => console.warn("menu keys update failed", error));
}

/** Menu actions of the app menu (Tauri only); returns an unlisten function. */
export function onMenuAction(handler: (action: string) => void): () => void {
  if (!isTauri) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<string>("menu", (event) => handler(event.payload)).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

/** Whether files dropped from the desktop come through the shell (Linux's WebKitGTK; see fileDrops.ts). */
export const nativeFileDrops = isTauri && /Linux/.test(navigator.platform || navigator.userAgent);

/** Files dropped on the window from the desktop (Linux only); returns an unlisten function. */
export function onFileDrop(handler: (drop: FileDrop) => void): () => void {
  if (!nativeFileDrops) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<FileDrop>("file-drop", (event) => handler(event.payload)).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

/** The `index`th file of a native drop, read by the shell. */
export async function readDroppedFile(drop: FileDrop, index: number): Promise<File> {
  const file = drop.files[index];
  const { invoke } = await import("@tauri-apps/api/core");
  const bytes = await invoke<ArrayBuffer>("read_dropped_file", { drop: drop.drop, index });
  return new File([bytes], file.name, { type: file.mediaType });
}

/** Whether the app pictures a design chat's screens natively for the canvas (macOS's WKWebView). */
export const picturesScreens = isTauri && typeof navigator !== "undefined" && /Macintosh/.test(navigator.userAgent);

/** A PNG of `rect` of a canvas screen (its frame's URL, laid out at `width` × `height`), `pixels` wide. */
export async function screenSnapshot(request: Pick<SnapshotRequest, "src" | "width" | "height" | "rect" | "pixels">): Promise<Blob> {
  const { invoke } = await import("@tauri-apps/api/core");
  const bytes = await invoke<ArrayBuffer>("screen_snapshot", {
    url: request.src,
    width: request.width,
    height: request.height,
    rect: request.rect,
    pixels: request.pixels,
  });
  return new Blob([bytes], { type: "image/png" });
}

/** Closes the views that picture screens, once no canvas shows. */
export async function releaseScreenSnapshots(): Promise<void> {
  if (!picturesScreens) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("screen_snapshots_release");
}

/** Opens a URL in the default browser. */
export async function openExternal(url: string): Promise<void> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_url", { url });
  } else {
    window.open(url, "_blank", "noopener");
  }
}

/** Closes the About window, from its own page. */
export async function closeAboutWindow(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("close_about_window");
}

/**
 * Quits the app and opens it again, to run the version an update put in its place. Returns false
 * in a plain browser, which cannot.
 */
export async function relaunchApp(): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("relaunch_app");
  return true;
}

/** Opens a document's preview in a window of its own, to put on another screen. The app's window
 * frames it as the reader does; a browser would keep the preview's address in its history. */
export async function openDocumentWindow(url: string, title: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_document_window", { url, title });
}

/** Reloads the document window if it shows this preview. */
export async function refreshDocumentWindow(url: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("refresh_document_window", { url });
}

/** Phone pairing stays in an unprivileged Chauffeur window, never a browser: `key` opens its page there. */
export async function openMobileConnection(key: string): Promise<void> {
  if (!isTauri) throw new Error("Open the Chauffeur app to connect your phone.");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_mobile_connection", { key });
}

/** Listen before draining: links received during desktop startup remain available. */
export async function onWorkspaceShareLink(onLink: (url: string) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const take = async () => {
    const link = await invoke<string | null>("take_workspace_share_link");
    if (link) onLink(link);
  };
  const unlisten = await listen("workspace-share-link", () => { void take().catch(console.error); });
  await take();
  return unlisten;
}
