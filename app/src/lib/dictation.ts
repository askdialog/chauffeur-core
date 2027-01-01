// What is said of dictation (docs/adr/dictation-where-one-writes.md), in the microphone's bubble, the
// first launch and the settings: what it brings, how far its download is, what went wrong and what to
// do about it. In everyday words: the model is named in the settings alone, where its licence asks it.

import type { DictationStatus } from "@chauffeur/protocol";
import { isMac } from "./keys";
import { sizeLabel } from "./localModels";
import type { Ending, Refusal } from "./native";
import type { SetupRow } from "./searchSetup";

const TITLE = "Say it instead of typing";
const MACHINE = isMac ? "Mac" : "computer";
const HERE = `Your voice becomes text on this ${MACHINE}, and never leaves it.`;
/** Said before the download: in another one, it would be for nothing. */
const LANGUAGES = "25 European languages";
const GOES_ON = "It goes on by itself.";

/** What there is to do or to wait for before one can speak; null once it is ready, and where it cannot run. */
export function dictationRow({ state, completed, total, error }: DictationStatus): SetupRow | null {
  switch (state) {
    case "missing":
      if (error) return { title: "The download stopped", detail: error, action: "Try again" };
      return { title: TITLE, detail: `${HERE} ${LANGUAGES}${total ? `, ${sizeLabel(total)} to download` : ""}.`, action: "Download" };
    case "downloading": {
      if (!total) return { title: "Downloading…", detail: GOES_ON };
      const percent = Math.min(100, Math.floor((completed * 100) / total));
      return { title: `Downloading, ${percent}%`, detail: `${sizeLabel(completed)} of ${sizeLabel(total)}. ${GOES_ON}`, percent };
    }
    case "preparing":
      return { title: "Getting it ready…", detail: GOES_ON };
    default:
      return null;
  }
}

/** What the settings say when there is nothing left to do. */
export function settledDictation({ state, total }: DictationStatus): SetupRow {
  if (state === "unsupported") return { title: TITLE, detail: `This ${MACHINE} cannot run it.` };
  return { title: TITLE, detail: `Ready: the microphone is beside what you write.${total ? ` Removing it frees ${sizeLabel(total)}.` : ""}` };
}

/** What a microphone has to say once it was pressed: it did not open, it closed by itself, or what was said is not written. */
export type Notice = Exclude<Refusal, { why: "given_up" }> | { why: Ending | "silence" } | { why: "unwritten"; detail: string };

export type NoticeText = {
  title: string;
  /** What to do about it. */
  detail: string;
  /** What the system answered, for who can read it. */
  answer?: string;
  action?: "Open System Settings" | "Try again";
};

export function noticeText(notice: Notice, mac = isMac): NoticeText {
  const sound = mac ? "System Settings › Sound › Input" : "your system's sound settings";
  const goOn = "Press the microphone to go on.";
  switch (notice.why) {
    case "denied":
      return mac
        ? { title: "Chauffeur cannot hear you", detail: "Allow it in System Settings › Privacy & Security › Microphone, then press the microphone again.", action: "Open System Settings" }
        : { title: "Chauffeur cannot hear you", detail: "Allow it to use the microphone in your system's settings, then press the microphone again." };
    case "no_microphone":
      return { title: "No microphone found", detail: `Connect one, or choose it in ${sound}.` };
    case "failed":
      return { title: "The microphone did not open", detail: `Press it again, or choose another one in ${sound}.`, answer: notice.detail };
    case "silence":
      return { title: "Nothing was heard", detail: `Speak closer to the microphone, or choose another one in ${sound}.` };
    case "too_long":
      return { title: "Stopped after 5 minutes", detail: `What you said is written. ${goOn}` };
    case "hidden":
      // On Linux, as soon as another window is used: it does not tell whether Chauffeur's is still in sight.
      return { title: mac ? "Stopped while Chauffeur was out of sight" : "Stopped when you left Chauffeur", detail: `What you said until then is written. ${goOn}` };
    case "microphone_gone":
      return { title: "The microphone was disconnected", detail: `What you said until then is written. ${goOn}` };
    case "unwritten":
      return { title: "What you said is not written yet", detail: notice.detail, action: "Try again" };
  }
}

/** How long one has been speaking: `0:07`, `2:05`. */
export function spokenFor(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
