// The words of Later and of reminders (docs/adr/inbox.md): what each moment offered is called, when
// one is, and the bounds of a moment the user picks.

import { hourText } from "./clock";
import { LATER_DAYS_MAX, type LaterChoice, laterChoices } from "./inbox";

const SOON = { "30m": "In 30 minutes", "1h": "In 1 hour", "3h": "In 3 hours" };

/** `In 3 hours · 23:10`, `Tomorrow at 09:00`, or `This morning at 09:00` in the night. */
export function choiceText({ choice, at }: { choice: LaterChoice; at: Date }, now: Date, hour = hourText): string {
  if (choice === "tomorrow") return `${at.getDate() === now.getDate() ? "This morning" : "Tomorrow"} at ${hour(at)}`;
  if (choice === "monday") return `Monday at ${hour(at)}`;
  return `${SOON[choice]} · ${hour(at)}`;
}

/** When a moment is, to end a sentence: `at 23:10`, `tomorrow at 09:00`, `on Monday at 09:00`, `on 4 January at 09:00`. */
export function momentText(at: Date, now: Date, hour = hourText): string {
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const days = Math.round((midnight(at) - midnight(now)) / 86_400_000);
  if (days === 0) return `at ${hour(at)}`;
  if (days === 1) return `tomorrow at ${hour(at)}`;
  const day = at.toLocaleDateString("en-GB", days < 7 ? { weekday: "long" } : { day: "numeric", month: "long" });
  return `on ${day} at ${hour(at)}`;
}

/** The choice the keyboard starts on: the last one the user took (`kept`), else tomorrow. */
export const usualChoice = (kept: string | null, now: Date): LaterChoice => laterChoices(now).find(({ choice }) => choice === kept)?.choice ?? "tomorrow";

/** What a date and time field takes: from the next minute to as far as the daemon keeps a moment. */
export function pickable(now: Date): { min: Date; max: Date } {
  return { min: new Date(Math.floor(now.getTime() / 60_000 + 1) * 60_000), max: new Date(now.getTime() + LATER_DAYS_MAX * 86_400_000) };
}

/** A moment as a date and time field holds it: local time, to the minute. */
export function fieldValue(at: Date): string {
  const two = (part: number) => String(part).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}
