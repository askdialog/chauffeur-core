// What is said of search by meaning (docs/adr/search-by-meaning-in-one-click.md), in ⌘K while it is
// not ready and in Settings: what it brings, how far turning it on is, or what stopped it. In
// everyday words: neither the program that runs its model nor the model is named.

import type { SearchStatus } from "@chauffeur/protocol";
import { sizeLabel } from "@/lib/localModels";

export type SetupRow = {
  title: string;
  detail: string;
  /** How far it is, in whole percent, when that is known. */
  percent?: number;
  action?: "Turn on" | "Download" | "Try again";
};

const TITLE = "Find it even when the words differ";
const EXAMPLE = "“the page was slow” also finds “high latency on checkout”.";
const HERE = "Stays on this computer.";
const GOES_ON = "You can close this: it goes on by itself.";
const SO_FAR = "It already finds what is read.";

/** What it brings, while its status is still being read. */
export const UNREAD_ROW: SetupRow = { title: TITLE, detail: `${EXAMPLE} ${HERE}` };

/** Fewer unread messages than this are read within the minute: not worth a line. */
const FEW = 100;

/**
 * What there is to say while search by meaning is not ready; null once it is, and once the user
 * turned it off, which is not offered again.
 */
export function setupRow(status: SearchStatus): SetupRow | null {
  const { setup, semantic } = status;
  if (setup?.error) return { title: "Search by meaning is on hold", detail: setup.error, action: "Try again" };
  if (setup?.step === "preparing") return { title: "Getting it ready…", detail: GOES_ON };
  if (setup?.step === "downloading") {
    if (!setup.total) return { title: "Downloading…", detail: GOES_ON };
    const done = percent(setup.completed, setup.total);
    return { title: `Downloading, ${done}%`, detail: `${sizeLabel(setup.completed)} of ${sizeLabel(setup.total)}. ${GOES_ON}`, percent: done };
  }
  if (semantic === "disabled") return null;
  if (semantic === "no_ollama" || semantic === "no_model") return offer(status);
  return setup || status.messages - status.messages_read > FEW ? reading(status) : null;
}

/** What Settings says when there is nothing left to do: on, or off with what it still takes on the disk. */
export function settledRow(status: SearchStatus): SetupRow {
  if (status.semantic !== "disabled") {
    const read = status.messages_read ? `, ${count(status.messages_read)} messages read` : "";
    return { title: TITLE, detail: `On${read}. ${HERE}` };
  }
  if (!keptSize(status)) return offer(status);
  const rest = status.download_size ? ` Turning it on downloads ${sizeLabel(status.download_size)}.` : "";
  return { title: TITLE, detail: `Off: only exact words are found. It still takes ${keptSize(status)} on this computer.${rest}`, action: "Turn on" };
}

/** What turning it off left on the disk, as Settings offers to delete it; null when that is next to nothing. */
export function keptSize(status: SearchStatus): string | null {
  return status.kept >= 1e6 ? sizeLabel(status.kept) : null;
}

function offer({ download_size: size }: SearchStatus): SetupRow {
  return { title: TITLE, detail: `${EXAMPLE} ${size ? `${sizeLabel(size)} to download. ` : ""}${HERE}`, action: "Turn on" };
}

function reading({ semantic, messages, messages_read: read }: SearchStatus): SetupRow {
  const far = `${count(read)} of ${count(messages)} messages`;
  const done = percent(read, messages);
  if (semantic === "on_battery") {
    return { title: "Waiting for the charger", detail: `${far} read: plug this computer in for the rest. ${SO_FAR}`, percent: done };
  }
  return { title: messages ? `Reading your history, ${far}` : "Reading your history…", detail: `${SO_FAR} ${GOES_ON}`, percent: done };
}

/** The app's English, whatever the Mac's language. */
function count(messages: number): string {
  return messages.toLocaleString("en-US");
}

function percent(done: number, all: number): number {
  return all ? Math.min(100, Math.floor((done * 100) / all)) : 0;
}
