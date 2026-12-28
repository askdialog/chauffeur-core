import type { ReviewReport } from "@chauffeur/protocol";

export type Tone = "neutral" | "accent" | "working" | "attention" | "danger" | "success";

/** A local calendar day, `YYYY-MM-DD`, of an ISO time or of a date already in that form. */
export function localDay(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) return value.slice(0, 10);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

function dayDate(day: string): Date {
  const [y, m, d] = localDay(day).split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** `Nov 8`, from a `YYYY-MM-DD` day or an ISO time, in local time. */
export function shortDay(value: string): string {
  const date = dayDate(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** `Oct 12–18`, or `Oct 26–Nov 1` across months. */
export function dayRange(from: string, to: string): string {
  const a = dayDate(from);
  const b = dayDate(to);
  if (a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear()) return `${shortDay(from)}–${b.getDate()}`;
  return `${shortDay(from)}–${shortDay(to)}`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Reports newest first; a weekly one before a daily one of the same day. */
export function reportsNewestFirst(reports: ReviewReport[]): ReviewReport[] {
  return [...reports].sort(
    (a, b) => localDay(b.date).localeCompare(localDay(a.date)) || (a.kind === b.kind ? 0 : a.kind === "weekly" ? -1 : 1),
  );
}

/**
 * Orders the daemon's answers: each is a whole snapshot, so one asked before a later answer was
 * applied (a poll sent before a save) must not overwrite it.
 */
export class SnapshotGate {
  private issued = 0;
  private applied = 0;
  private floor = 0;
  private waiting: Array<() => unknown> = [];
  mutating = false;

  issue(): number {
    return ++this.issued;
  }

  /** Whether no request was sent after `ticket`: its failure is then the page's current state. */
  isLatest(ticket: number): boolean {
    return ticket === this.issued;
  }

  /** No poll may cross a user mutation, including one sent before the save reached the daemon. */
  beginMutation(): number {
    this.mutating = true;
    this.floor = this.issue();
    return this.floor;
  }

  endMutation(): void {
    this.mutating = false;
    for (const read of this.waiting.splice(0)) read();
  }

  /** Runs `read` now, or once the write under way settles: a read skipped meanwhile is not lost. */
  whenFree(read: () => unknown): void {
    if (this.mutating) {
      if (!this.waiting.includes(read)) this.waiting.push(read);
    } else read();
  }

  /** Whether the answer to request `ticket` may replace the data; it then becomes the latest. */
  accept(ticket: number): boolean {
    if (ticket < this.floor || ticket <= this.applied) return false;
    this.applied = ticket;
    return true;
  }
}

