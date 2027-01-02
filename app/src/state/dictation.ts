// Dictation (docs/adr/dictation-where-one-writes.md): what the daemon says of the model that writes on
// this computer, for the microphones, the first launch and the settings, and what is being said. One
// microphone hears at a time, for one message field and while it shows that it does. What is understood
// so far shows meanwhile; the field gets the words once the daemon wrote them down: where its caret was,
// never sent.

import type { DictationStatus } from "@chauffeur/protocol";
import { useEffect } from "react";
import { create } from "zustand";
import type { Place } from "@/lib/caret";
import type { Notice } from "@/lib/dictation";
import { livePreview } from "@/lib/livePreview";
import { cancelRecording, type Ending, readRecording, startRecording, stopRecording } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { letsGo, pressed } from "@/lib/shortcuts";
import { withinReach } from "@/lib/withinReach";
import { client, toast, useApp } from "./app";

/** A message field one can speak in. */
export type Field = {
  /** The same each time it shows: words still on their way find it again. */
  id: string;
  focus: () => void;
  /** Where the words go: asked for as one starts to speak, for the field may be gone once they are there. */
  place: () => Place;
};

export type Recording = {
  field: Field;
  place: Place;
  /** Tells this press from another, while the microphone opens. */
  press: number;
  /** When it began to hear; null while it opens, or while the system asks the user to allow it. */
  since: number | null;
  /** How loud it was lately, the latest last. */
  levels: number[];
  /** What is understood so far of what is said. */
  soFar: string;
};

/** What is to be told of what was said, and how to have it written again when it was not. */
export type Told = { notice: Notice; again?: () => void };
/** What became of what was said: the daemon is writing it down, for this press and no later one, or why it is not. */
type Said = ({ writing: number } | Told) & { place: Place; soFar: string };

type Dictation = {
  /** Null until the daemon said. */
  status: DictationStatus | null;
  /** Why it could not be read. */
  unread: string | null;
  /** The daemon is asked to download it, or to remove it. */
  asking: boolean;
  /** The user does not want it offered again. */
  declined: boolean;
  recording: Recording | null;
  /** By field. */
  said: Record<string, Said>;
};

const DECLINED_KEY = "chauffeur.dictationDeclined";
/** How many levels are kept to draw: about a second. */
const LEVELS = 14;
/** Sooner than this, a second press is a double click's, and does not end what the first one opened. */
const DOUBLE_CLICK_MS = 500;
/** How often a microphone that hears is checked to be seen. */
const LOOK_MS = 100;

export const useDictation = create<Dictation>(() => ({
  status: null,
  unread: null,
  asking: false,
  declined: localStorage.getItem(DECLINED_KEY) === "1",
  recording: null,
  said: {},
}));

const get = useDictation.getState;
const set = useDictation.setState;

// --- the model on this computer ---

/** Bumped by each answer that changes it: one read before is out of date. */
let revision = 0;
let reading: Promise<void> | null = null;
/** It was on its way when last heard of: the user is told once it is there. */
let coming = false;

function accept(status: DictationStatus) {
  set({ status, unread: null });
  if (coming && status.state === "ready") toast("Dictation is ready: press the microphone and speak.");
  coming = status.state === "downloading" || status.state === "preparing";
}

export function readDictation(): Promise<void> {
  const asked = revision;
  return (reading ??= client
    .call("dictation.status", {})
    .then(
      (status) => { if (asked === revision) accept(status); },
      // What it said before no longer holds: it may be another daemon, which knows nothing of it.
      (error: unknown) => { if (asked === revision) set({ status: null, unread: errorMessage(error) }); },
    )
    .finally(() => { reading = null; }));
}

/** What the daemon says of it, followed while it changes by itself. */
export function useDictationStatus(): DictationStatus | null {
  const status = useDictation((s) => s.status);
  const unread = useDictation((s) => s.unread !== null);
  const connected = useApp((s) => s.connection.status === "open");
  // A download that stopped may go on by itself once the internet is back.
  const every = status?.state === "downloading" || status?.state === "preparing" ? 1500 : status?.error || unread ? 30_000 : null;
  useEffect(() => {
    if (connected) void readDictation();
  }, [connected]);
  useEffect(() => {
    if (!connected || every === null) return;
    const timer = setInterval(() => void readDictation(), every);
    return () => clearInterval(timer);
  }, [connected, every]);
  return status;
}

async function ask(method: "dictation.download" | "dictation.remove", failure: string) {
  set({ asking: true });
  try {
    const status = await client.call(method, {});
    revision++;
    accept(status);
  } catch (error) {
    toast(`${failure}: ${errorMessage(error)}`, "error");
  } finally {
    set({ asking: false });
  }
}

/** Starts the download, or takes up one that stopped. The daemon goes on with it whatever is closed here. */
export const downloadDictation = () => ask("dictation.download", "Could not download it");
/** Gives its room back, a download under way included. */
export const removeDictation = () => ask("dictation.remove", "Could not remove it");

export function declineDictation() {
  localStorage.setItem(DECLINED_KEY, "1");
  set({ declined: true });
}

// --- what is being said ---

let presses = 0;
/** Every recording so far has ended, its sound handed over or forgotten: the microphone opens again from then on. */
let closed: Promise<void> = Promise.resolve();
/** `last` is ending. What it gives is not kept here: a sound, up to 13 MB of it, goes once its words are written. */
const closes = (last: Promise<unknown>) => { closed = Promise.allSettled([closed, last]).then(() => {}); };

const isWriting = (said: Said | undefined): said is Said & { writing: number } => !!said && "writing" in said;
export const useWriting = (field: string): boolean => useDictation((s) => isWriting(s.said[field]));
/** What is to be told in this field. */
export const useTold = (field: string): Told | null => useDictation((s) => { const said = s.said[field]; return said && !isWriting(said) ? said : null; });
/** Whether words are on their way to this field: what is written there waits for them before it is sent. */
export const useDictating = (field: string): boolean => useDictation((s) => s.recording?.field.id === field || isWriting(s.said[field]));

/** What is understood so far of what is said in this field, and of what was until it is written. */
export const useSoFar = (field: string): string => useDictation((s) => (s.recording?.field.id === field ? s.recording : s.said[field])?.soFar ?? "");

function tell(field: string, what: Said | null) {
  const { [field]: _, ...others } = get().said;
  set({ said: what ? { ...others, [field]: what } : others });
}

/** Nothing more comes of what was said in this field: the user gave it up, or read why it is not written. */
export function forget(field: string): void {
  get().said[field]?.place.drop();
  tell(field, null);
}

/** Whether it heard for longer than a double click takes. A word may be shorter. */
const lasted = ({ since }: Recording) => since !== null && Date.now() - since >= DOUBLE_CLICK_MS;

/** The microphone of `field` was pressed. One that hears for another field is done: its words go there. */
export async function dictate(field: Field): Promise<void> {
  const other = get().recording;
  if (other) putAway(other);
  const press = ++presses;
  const mine = () => { const { recording } = get(); return recording?.press === press ? recording : null; };
  forget(field.id);
  field.focus();
  set({ recording: { field, place: field.place(), press, since: null, levels: Array<number>(LEVELS).fill(0), soFar: "" } });
  keepInSight(mine);
  const preview = livePreview({
    read: readRecording,
    ask: (params) => client.call("dictation.preview", params),
    show: (soFar) => {
      const recording = mine();
      if (!recording) return;
      recording.place.show?.(soFar);
      set({ recording: { ...recording, soFar } });
    },
  });
  await closed;
  if (!mine()) return;
  const refusal = await startRecording((heard) => {
    const recording = mine();
    if (!recording) return;
    if ("over" in heard) return void writeDown(recording, heard.over);
    set({ recording: { ...recording, levels: [...recording.levels.slice(1), heard.level] } });
    if (recording.since !== null) preview(recording.since);
  });
  const recording = mine();
  if (!recording) return;
  if (!refusal) return set({ recording: { ...recording, since: Date.now() } });
  const { place } = recording;
  place.drop();
  set({ recording: null });
  if (refusal.why !== "given_up") tell(field.id, { notice: refusal, place, soFar: "" });
}

/**
 * The microphone hears only while the user sees that it does, and can end it. Whatever takes what says
 * so from them closes it: the window put away, a dialog over it, another view in its place, files to choose.
 */
function keepInSight(mine: () => Recording | null) {
  const look = () => {
    const recording = mine()!;
    const shown = [...document.querySelectorAll<HTMLElement>("[data-dictating]")].filter((one) => one.dataset.dictating === recording.field.id);
    if (document.hidden) putAway(recording, "hidden");
    else if (!shown.some(withinReach)) putAway(recording);
  };
  // The system's file picker holds the whole window, which the page does not see.
  const pick = ({ target }: Event) => { if (target instanceof window.HTMLInputElement && target.type === "file") putAway(mine()!); };
  const timer = setInterval(look, LOOK_MS);
  document.addEventListener("visibilitychange", look);
  document.addEventListener("click", pick, true);
  const unfollow = useDictation.subscribe(() => {
    if (mine()) return;
    unfollow();
    clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
    document.removeEventListener("click", pick, true);
  });
}

/** The microphone closes without Done: what was said so far is written in its message, however short. */
function putAway(recording: Recording, ending?: Ending) {
  if (recording.since === null) close(recording);
  else void writeDown(recording, ending);
}

/** The microphone closes, and what it heard is forgotten. */
function close({ place }: Recording) {
  place.drop();
  set({ recording: null });
  closes(cancelRecording().catch((error: unknown) => console.warn("could not close the microphone", error)));
}

/** The user is done speaking in this field: the microphone closes, and the words come where the caret is. */
export function finishDictating(field: string): void {
  const { recording } = get();
  if (recording?.field.id !== field || !lasted(recording)) return;
  void writeDown(recording);
  recording.field.focus();
}

/** The user gives up what they say in this field, or what is being written down. */
export function cancelDictating(field: string): void {
  const { recording } = get();
  if (recording?.field.id !== field) return forget(field);
  close(recording);
  recording.field.focus();
}

/** This field is gone. What was said in it is written where its message is kept, or forgotten with it. */
export function leaveField(field: string): void {
  const { recording, said } = get();
  if (recording?.field.id === field) return recording.place.keeps ? putAway(recording) : close(recording);
  if (said[field]?.place.keeps === false) forget(field);
}

async function writeDown(recording: Recording, ending?: Ending): Promise<void> {
  const { field, place, soFar } = recording;
  const short = !lasted(recording);
  place.hold();
  const sound = stopRecording();
  closes(sound);
  set({ recording: null });
  await transcribe(field.id, sound, place, { soFar, short, ending });
}

/**
 * The sound is kept until its words are written: said again, they would not be the same. Until then, what
 * was understood of them stays in sight. That a `short` one holds none is no news to the user.
 */
async function transcribe(field: string, sound: Promise<string>, place: Place, heard: { soFar: string; short: boolean; ending?: Ending }): Promise<void> {
  const { soFar, short, ending } = heard;
  const writing = ++presses;
  tell(field, { writing, place, soFar });
  /** Not once the user gave it up. */
  const wanted = () => { const said = get().said[field]; return isWriting(said) && said.writing === writing; };
  const say = (told: Told) => { if (wanted()) tell(field, { ...told, place, soFar: told.again ? soFar : "" }); };
  let audio: string;
  try {
    audio = await sound;
  } catch (error) {
    place.drop();
    return say({ notice: { why: "failed", detail: errorMessage(error) } });
  }
  let words: string;
  try {
    words = (await client.call("dictation.transcribe", { audio })).text.trim();
  } catch (error) {
    say({ notice: { why: "unwritten", detail: errorMessage(error) }, again: () => void transcribe(field, sound, place, heard) });
    // It may have been removed from another window.
    return void readDictation();
  }
  if (!wanted()) return;
  if (!words) {
    place.drop();
    return short ? tell(field, null) : say({ notice: { why: "silence" } });
  }
  // What showed of them goes as they come, in one go: a plain field lent it the room they take.
  tell(field, { writing, place, soFar: "" });
  place.write(words);
  if (ending) say({ notice: { why: ending } });
  else tell(field, null);
}

// --- its keys ---

/** What is around a message, the nearest text to `beside`, and its microphone. */
function aroundMessage(beside: HTMLElement): HTMLElement | null {
  let box = beside.parentElement;
  while (box && !box.querySelector("textarea, [contenteditable=true]")) box = box.parentElement;
  return box;
}

/**
 * Whether Esc is for what is said in the message `shown` is beside: the keyboard is in it, or nowhere
 * and nothing opened over it. A menu, a terminal or another chat keeps its own, and a view one moves is
 * let go of with it.
 */
function takesEscape(shown: HTMLElement): boolean {
  if (shown.closest("[inert]") || document.querySelector("[data-drag-cover].cursor-grabbing")) return false;
  const typed = document.activeElement?.closest("input, textarea, [contenteditable=true]");
  if (!typed) return ![...document.querySelectorAll("[role=dialog], [role=menu], [data-popover]")].some((one) => !one.contains(shown) && !one.closest("[inert]"));
  const box = aroundMessage(shown);
  return !!box?.contains(typed) && !box.querySelector("[data-popover]");
}

/** Let go sooner, the shortcut was only pressed: the microphone stays open until its next press. */
const HELD_MS = 500;
/** The shortcut's keys are down since then, for this press of the microphone and no other. */
let held: { keys: KeyboardEvent; since: number; press: number } | null = null;
/** The shortcut's own key, when it is the last one pressed. */
let lastKey: string | null = null;

/**
 * The microphone the shortcut presses: of the message the keyboard is in, else of the one in sight. None
 * behind a dialog. Where words are being written, it has nothing to press, and no other is pressed for it.
 */
function microphone(): HTMLElement | undefined {
  const inSight = [...document.querySelectorAll<HTMLElement>("[data-dictate], [data-dictating]")].filter(withinReach);
  return inSight.find((one) => aroundMessage(one)?.contains(document.activeElement)) ?? inSight[0];
}

/** The shortcut is pressed: as the microphone is, or as Done while it hears. */
function shortcut(event: KeyboardEvent) {
  if (event.repeat) {
    // Each repeat would ring on macOS, and be typed once ⌘ is let go a moment before it.
    if (event.code === lastKey) event.preventDefault();
    return;
  }
  lastKey = !event.defaultPrevented && pressed(event, "dictation.toggle") ? event.code : null;
  if (lastKey === null) return;
  const { recording } = get();
  if (recording) finishDictating(recording.field.id);
  else {
    const pressable = microphone();
    if (!pressable) return;
    pressable.click();
  }
  event.preventDefault();
  const current = get().recording;
  held = current && { keys: event, since: Date.now(), press: current.press };
}

/** The shortcut is let go: who held it is done. So are they once another window has the keyboard, where nobody would see it let go. */
function letGo(unseen: boolean) {
  const { recording } = get();
  const last = held;
  held = null;
  if (!last || recording?.press !== last.press) return;
  if (unseen || Date.now() - last.since >= HELD_MS) putAway(recording);
}

if (typeof window !== "undefined") {
  // After the editors, which may have a use for the same keys.
  window.addEventListener("keydown", shortcut);
  window.addEventListener("keyup", (event) => { if (held && letsGo(event, held.keys)) letGo(false); }, true);
  window.addEventListener("blur", () => letGo(true));
  // Before the dialog the message is in, which would close, and the agent, which would be interrupted.
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    const shown = [...document.querySelectorAll<HTMLElement>("[data-dictating]")].find(takesEscape);
    if (!shown) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelDictating(shown.dataset.dictating!);
  }, true);
}
