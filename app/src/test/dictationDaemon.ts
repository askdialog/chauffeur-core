// Dictation on a fake shell and a fake daemon, for its tests (inside a `domTest`, before anything of
// the app is imported): no microphone opens, and what is heard, refused or written is what the test says.

import { spyOn } from "bun:test";
import type { DictationPreviewResult, DictationSettled, DictationStatus } from "@chauffeur/protocol";
import { act } from "react";
import type { Heard, Refusal } from "@/lib/native";

export const MISSING: DictationStatus = { state: "missing", completed: 0, total: 671_000_000, error: null };
export const READY: DictationStatus = { state: "ready", completed: 671_000_000, total: 671_000_000, error: null };

/** `others` sets up a daemon for the other calls, once the shell is there; they get nothing otherwise. */
export async function dictationDaemon(status: DictationStatus, others?: () => Promise<unknown>) {
  /** What was asked of the shell's microphone and of the daemon's dictation, in order. */
  const asked: string[] = [];
  let hear: ((heard: Heard) => void) | null = null;
  const daemon = {
    /** What it says of the model, an `Error` when it knows nothing of it. */
    status: status as DictationStatus | Error,
    asked,
    /** What the microphone answers when it is opened; it waits for the promise. */
    opening: null as Refusal | Promise<Refusal | null> | null,
    /** What closing the microphone without its sound waits for, as a headset makes it. */
    closing: undefined as Promise<void> | undefined,
    /** What the daemon writes down, an `Error` when it cannot. */
    written: "Fix the login page." as string | Error | Promise<string>,
    /** What it understands of what is said meanwhile, an `Error` when it cannot tell before the end. */
    understood: new Error("no preview on this computer") as DictationPreviewResult | Error | Promise<DictationPreviewResult>,
    /** The sounds it was asked about meanwhile, each named after where it starts; none to get the model ready. */
    previews: [] as string[],
    /** One goes on speaking, and this is what is understood of it. */
    understands: async (text: string, settled: DictationSettled | null = null) => {
      daemon.understood = { text, settled };
      speakFor(1000);
      await daemon.hears({ level: 0.5 });
    },
    /** What its answer to a download or a removal waits for. */
    answering: undefined as Promise<void> | undefined,
    /** What `stop_recording` gives. */
    sound: "c291bmQ=" as string,
    /** What the microphone hears, or that it closed by itself. */
    hears: (heard: Heard) => act(async () => hear?.(heard)),
  };
  const shell = {
    transformCallback: () => 1,
    invoke: async (command: string, args?: { heard?: { onmessage: (heard: Heard) => void }; from?: number }) => {
      if (command === "read_recording") return `from ${args!.from}`;
      asked.push(command);
      if (command === "start_recording") {
        hear = args!.heard!.onmessage;
        const refusal = await daemon.opening;
        if (refusal) throw refusal;
      }
      if (command === "stop_recording") return daemon.sound;
      if (command === "cancel_recording") await daemon.closing;
    },
  };
  Object.assign(window, { __TAURI_INTERNALS__: shell });
  Object.assign(document, { execCommand: insertText });
  layOut();
  await others?.();
  const { client, useApp } = await import("@/state/app");
  useApp.setState({ connection: { status: "open", daemonVersion: "test" } });
  const call = spyOn(client, "call");
  const rest = call.getMockImplementation();
  call.mockImplementation((async (method: string, params: Record<string, unknown>) => {
    if (method === "dictation.status") {
      if (daemon.status instanceof Error) throw daemon.status;
      return daemon.status;
    }
    if (!method.startsWith("dictation.")) return rest ? rest(method as never, params as never) : { commands: [] };
    if (method === "dictation.preview") {
      daemon.previews.push(params.audio as string);
      const understood = await daemon.understood;
      if (understood instanceof Error) throw understood;
      return understood;
    }
    asked.push(params.audio ? `${method} ${params.audio as string}` : method);
    if (method === "dictation.transcribe") {
      const written = await daemon.written;
      if (written instanceof Error) throw written;
      return { text: written };
    }
    await daemon.answering;
    daemon.status = method === "dictation.remove" ? MISSING : { ...MISSING, state: "downloading" };
    return daemon.status;
  }) as never);
  return Object.assign(daemon, { call });
}

/**
 * Enough of a layout for what can be seen and pressed, which this DOM lacks: each element at a place of
 * its own, under whatever covers the whole page, unless it is behind a dialog or in a view put away.
 */
function layOut() {
  const all = () => [...document.querySelectorAll("*")];
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const at = all().indexOf(this);
    return { x: at, y: 0, left: at, right: at, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
  };
  document.elementsFromPoint = (x) => {
    const one = all()[x] ?? document.body;
    const covers = all().filter((cover) => cover.matches(".fixed.inset-0:not(.pointer-events-none)") && !cover.contains(one));
    return [...covers.reverse(), one.closest("[inert], .invisible") ? document.body : one];
  };
}

/** The window is put away, or comes back. */
export const putWindowAway = (hidden = true) => act(async () => {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new window.Event("visibilitychange"));
});

/** As a browser types over the selection of the field that has the keyboard, whichever it is, which this DOM does not. */
function insertText(_command: string, _ui: boolean, words: string) {
  const field = document.activeElement as HTMLTextAreaElement;
  const { value, selectionStart, selectionEnd } = field;
  const written = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!;
  written.set!.call(field, value.slice(0, selectionStart) + words + value.slice(selectionEnd));
  field.setSelectionRange(selectionStart + words.length, selectionStart + words.length);
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
  return true;
}

const clock = Date.now.bind(Date);
let ahead = 0;
/** Time passes, without waiting: past what a double click takes. */
export function speakFor(ms = 7000) {
  ahead += ms;
  spyOn(Date, "now").mockImplementation(() => clock() + ahead);
}
