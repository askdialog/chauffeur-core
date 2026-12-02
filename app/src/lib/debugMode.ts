// Debug mode in Settings › General (docs/adr/debug-mode-and-logs-export.md): the daemon stores
// when it ends; it is on while that time is ahead.

/** "On until 14:05" today, "On until Dec 3, 14:05" another day; null while off. */
export function debugModeLabel(until: string | null | undefined, now = new Date()): string | null {
  if (!until) return null;
  const end = new Date(until);
  if (Number.isNaN(end.getTime()) || end <= now) return null;
  const time = end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (end.toDateString() === now.toDateString()) return `On until ${time}`;
  return `On until ${end.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
