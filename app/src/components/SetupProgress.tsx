// What is being set up on this computer (search by meaning, dictation), as its row says it: what it
// brings, how far its download is, or what stopped it.

import type { SetupRow } from "@/lib/searchSetup";

export function SetupProgress({ row }: { row: SetupRow }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="text-[12.5px] text-fg">{row.title}</div>
      {/* The step alone: read out at each percent, it would never stop. */}
      <span role="status" className="sr-only">{row.action ? "" : row.title.split(/, \d/)[0]}</span>
      <p role={row.action === "Try again" ? "alert" : undefined} className="text-[11.5px] leading-snug text-muted selectable">{row.detail}</p>
      {row.percent !== undefined && (
        <div role="progressbar" aria-label={row.title} aria-valuenow={row.percent} aria-valuemin={0} aria-valuemax={100} className="mt-1.5 h-1 overflow-hidden rounded bg-line">
          <div className="h-full bg-accent transition-[width]" style={{ width: `${row.percent}%` }} />
        </div>
      )}
    </div>
  );
}
