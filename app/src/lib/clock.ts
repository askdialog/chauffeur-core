// How the user's computer writes an hour. A web view follows the language of the app, not the clock
// the user set: on a Mac in English set to France, it writes 11:10 PM where macOS writes 23:10.

import { twentyFourHourClock } from "./native";

/** Null until the Mac said, and where only the web view can tell. */
let twentyFour: boolean | null = null;

/** Asks the Mac: as the app starts, and as it comes back in front. */
export async function readClock(): Promise<void> {
  twentyFour = await twentyFourHourClock();
}

/** `23:10` or `11:10 PM`. */
export function hourText(at: Date, whole = twentyFour): string {
  const twelve = whole === null ? new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12 : !whole;
  return at.toLocaleTimeString([], { hour: twelve ? "numeric" : "2-digit", minute: "2-digit", hourCycle: twelve ? "h12" : "h23" });
}
