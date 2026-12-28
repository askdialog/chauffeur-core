// Routines (docs/adr/routines.md), which the app calls automations: how it words their state and
// schedule. Pure: the daemon computes the next run, this only says it.

import type { RoutineFindInfo, RoutineInfo, RoutineSchedule, SectionInfo, Weekday, WorkspaceInfo } from "@chauffeur/protocol";

export const DAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_NAMES: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** Weekdays and local times denote sets, irrespective of how they were ordered in TOML. */
export function sameSchedule(a: RoutineSchedule, b: RoutineSchedule): boolean {
  return a.every_minutes === b.every_minutes && a.every_days === b.every_days && a.from === b.from &&
    [...a.days].sort().join() === [...b.days].sort().join() && [...a.times].sort().join() === [...b.times].sort().join();
}

/** The routine whose workspace this is, if any. */
export function routineOfWorkspace(routines: Record<string, RoutineInfo>, workspaceId: string): RoutineInfo | undefined {
  return Object.values(routines).find((routine) => routine.workspace_id === workspaceId);
}

/**
 * "Weekdays at 08:00", "Every day at 08:00 and 17:30", "Mon, Thu at 09:00", "Every 3 days at
 * 09:00"; "No schedule".
 */
export function scheduleText(schedule: RoutineSchedule): string {
  if (schedule.every_minutes) return schedule.every_minutes === 1 ? "Every minute" : `Every ${schedule.every_minutes} minutes`;
  const days = DAYS.filter((day) => schedule.days.includes(day));
  const times = [...schedule.times].sort();
  const every = schedule.every_days;
  if ((days.length === 0 && !every) || times.length === 0) return "No schedule";
  const when = every
    ? every === 1
      ? "Every day"
      : `Every ${every} days`
    : days.length === 7
      ? "Every day"
      : days.length === 5 && !days.includes("sat") && !days.includes("sun")
        ? "Weekdays"
        : days.length === 2 && days.includes("sat") && days.includes("sun")
          ? "Weekends"
          : days.map((day) => DAY_NAMES[day]).join(", ");
  const at = times.length === 1 ? times[0] : `${times.slice(0, -1).join(", ")} and ${times[times.length - 1]}`;
  return `${when} at ${at}`;
}

/** A moment in as few words as possible: "08:00" today, "Tue 08:00" within the week, else the date. */
export function whenText(rfc3339: string, now: Date): string {
  const { days, weekday, date, time } = momentOf(rfc3339, now);
  if (days === 0) return time;
  return days > 0 && days < 7 ? `${weekday} ${time}` : `${date} ${time}`;
}

/** A moment where there is room for its day: "Today, 08:00", "Tomorrow, 08:00", "Wed 30 Dec, 06:00". */
export function dayText(rfc3339: string, now: Date): string {
  const { days, weekday, date, time } = momentOf(rfc3339, now);
  return `${NEAR_DAYS[days] ?? `${weekday} ${date}`}, ${time}`;
}

const NEAR_DAYS: Record<number, string> = { [-1]: "Yesterday", 0: "Today", 1: "Tomorrow" };

/** Such a text after other words: "Proposed today, 09:00", but "Proposed Mon 4 Jan, 09:00". */
export const afterWords = (text: string): string => (/^(Yesterday|Today|Tomorrow|After|As|None)\b/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text);

/** A moment's parts, local time; `days` counts the midnights from now. */
function momentOf(rfc3339: string, now: Date) {
  const at = new Date(rfc3339);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return {
    days: Math.round((startOf(at) - startOf(now)) / 86_400_000),
    weekday: DAY_NAMES[DAYS[(at.getDay() + 6) % 7]],
    date: at.toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
    time: at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
  };
}

/** The routine's state in a few words, for the row of its workspace once pinned. */
export function stateText(routine: RoutineInfo, now: Date): string {
  if (routine.state === "draft") return "draft";
  if (routine.state === "paused") return "paused";
  if (routine.pending) return "active · run due";
  return routine.next_run_at ? `active · ${whenText(routine.next_run_at, now)}` : "active";
}

/** The section the daemon files the routines in: nothing but its name tells it, so that renamed it is the user's. */
export const isRoutinesSection = (section: SectionInfo): boolean => section.name.toLowerCase() === "routines";

/** Whether a workspace is named and filed as the daemon does a routine's: a sign, not a proof. */
export function filedAsRoutine(workspace: WorkspaceInfo, sections: SectionInfo[]): boolean {
  if (workspace.parent_id || !workspace.slug.startsWith("routine-")) return false;
  return sections.some((section) => section.id === workspace.section_id && isRoutinesSection(section));
}

/** What Find routines is at, or how many of its suggestions wait; null when there is nothing to say. */
export function suggestionsText(find: RoutineFindInfo | null): string | null {
  if (!find) return null;
  if (find.running) return "Looking through your messages…";
  const waiting = find.suggestions.length;
  return waiting > 0 ? `${waiting} ${waiting === 1 ? "suggestion" : "suggestions"}` : null;
}
