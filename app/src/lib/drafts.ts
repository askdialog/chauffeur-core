// What the user started writing in a chat's composer, kept when they look at another chat or
// workspace and come back: the text survives a restart of the app, the attachments only while it runs.
// A composer shown while its draft is written from elsewhere (a design chat's comments, "Keep
// these") is told, so that it takes the text.

import type { SendMode } from "@chauffeur/protocol";
import type { PendingImage } from "./images";

const KEY = "chauffeur.drafts";
/** Drafts kept at most: the oldest go first. */
const MAX = 200;

type Store = Pick<Storage, "getItem" | "setItem">;

/** A message the daemon was asked to send, and how: asked for again under its `id`, it goes once. */
export type Send = { id: string; mode: SendMode };

type SavedDraft = string | { text: string; send: Send };

const idsOf = (files: PendingImage[]) => files.map((file) => file.id).join();

export class Drafts {
  private texts: Record<string, string> = {};
  private attached = new Map<string, PendingImage[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<string, Set<{ text: (value: string) => void; files?: (value: PendingImage[]) => void }>>();
  /** The drafts that are a message sent without an answer, as it was. */
  private lost = new Map<string, Send & { text: string; files: string }>();

  constructor(private storage: Store | null) {
    try {
      const saved: Record<string, SavedDraft> = JSON.parse(storage?.getItem(KEY) ?? "{}") ?? {};
      for (const [key, draft] of Object.entries(saved)) {
        if (typeof draft === "string") this.texts[key] = draft;
        else {
          this.texts[key] = draft.text;
          this.lost.set(key, { ...draft.send, text: draft.text, files: "" });
        }
      }
    } catch {
      this.texts = {};
      this.lost.clear();
    }
  }

  text(key: string): string {
    return this.texts[key] ?? "";
  }

  setText(key: string, text: string) {
    if ((this.texts[key] ?? "") === text) return;
    if (this.lost.get(key)?.text !== text) this.lost.delete(key);
    delete this.texts[key];
    if (text) this.texts[key] = text;
    for (const listener of this.listeners.get(key) ?? []) listener.text(text);
    const keys = Object.keys(this.texts);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX))) delete this.texts[old];
    // Written a moment after the last keystroke, not on every one.
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 300);
  }

  /** Returns what stops the calls when the composer closes. */
  subscribe(key: string, text: (value: string) => void, files?: (value: PendingImage[]) => void): () => void {
    const listener = { text, files };
    const set = this.listeners.get(key) ?? new Set();
    set.add(listener);
    this.listeners.set(key, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  files(key: string): PendingImage[] {
    return this.attached.get(key) ?? [];
  }

  setFiles(key: string, files: PendingImage[]) {
    if (this.lost.get(key)?.files !== idsOf(files)) this.lost.delete(key);
    if (files.length) this.attached.set(key, files);
    else this.attached.delete(key);
    for (const listener of this.listeners.get(key) ?? []) listener.files?.(files);
  }

  /**
   * Puts back a message that was not sent, before anything written since. `send`: its answer was
   * lost, and the daemon may have it all the same.
   */
  putBack(key: string, text: string, files: PendingImage[], send?: Send) {
    const since = this.text(key) || this.files(key).length > 0;
    this.setText(key, [text, this.text(key)].filter(Boolean).join("\n"));
    this.setFiles(key, [...files, ...this.files(key)]);
    if (send && !since) this.lost.set(key, { ...send, text, files: idsOf(files) });
  }

  /** What this draft was sent as, when its answer was lost and the user left it as it was. */
  unanswered(key: string): Send | undefined {
    const lost = this.lost.get(key);
    return lost && { id: lost.id, mode: lost.mode };
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const saved: Record<string, SavedDraft> = { ...this.texts };
    for (const [key, { text, files, id, mode }] of this.lost) {
      // Attachments do not survive a restart, so the restored payload would differ.
      if (!files && saved[key] === text) saved[key] = { text, send: { id, mode } };
    }
    this.storage?.setItem(KEY, JSON.stringify(saved));
  }
}

export const drafts = new Drafts(typeof localStorage === "undefined" ? null : localStorage);

// A draft typed just before the app closes is written all the same.
if (typeof window !== "undefined") window.addEventListener("beforeunload", () => drafts.flush());
