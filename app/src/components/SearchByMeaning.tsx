// Search by meaning, turned on in one click (docs/adr/search-by-meaning-in-one-click.md): one row, at
// the bottom of ⌘K while it is not ready, and in Settings › This Mac, which can also turn it off. The
// daemon does it all; closing either stops nothing.

import type { SearchStatus } from "@chauffeur/protocol";
import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { pageName } from "@/lib/settings";
import { errorMessage } from "@/lib/rpc";
import { type SetupRow, setupRow } from "@/lib/searchSetup";
import { client, toast } from "@/state/app";
import { Button, IconButton } from "./ui";

/** The daemon's word on search by meaning, read again while it is on screen. */
export function useSearchStatus() {
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const accept = useCallback((next: SearchStatus) => {
    revision.current++;
    setError(null);
    setStatus(next);
  }, []);
  const read = useCallback(() => {
    const started = revision.current;
    void client.call("search.status", {}).then(
      (next) => { if (started === revision.current) accept(next); },
      (failure) => { if (started === revision.current) setError(errorMessage(failure)); },
    );
  }, [accept]);
  useEffect(() => {
    read();
    const timer = setInterval(read, 1500);
    return () => { revision.current++; clearInterval(timer); };
  }, [read]);
  return [status, accept, error, read] as const;
}

/** One of the row's actions at a time; its failure is said, and its answer is the new status. */
export function useSearchSwitch(onStatus: (status: SearchStatus) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (name: string, call: () => Promise<SearchStatus>, failure: string) => {
    setBusy(name);
    try {
      onStatus(await call());
      return true;
    } catch (error) {
      toast(`${failure}: ${errorMessage(error)}`, "error");
      return false;
    } finally {
      setBusy(null);
    }
  };
  return {
    busy,
    turnOn: () => run("on", () => client.call("search.turn_on", {}), "Could not turn search by meaning on"),
    turnOff: () => run("off", () => client.call("search.turn_off", { free: false }), "Could not turn search by meaning off"),
    free: () => run("free", () => client.call("search.turn_off", { free: true }), "Could not delete its files"),
  };
}

export function SearchProgress({ row }: { row: SetupRow }) {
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

/** At the bottom of ⌘K: nothing once it is ready, or once the user turned it off. */
export function SearchByMeaningRow({ status, onStatus, onDone }: { status: SearchStatus; onStatus: (status: SearchStatus) => void; onDone: () => void }) {
  const { busy, turnOn, turnOff } = useSearchSwitch(onStatus);
  const row = setupRow(status);
  if (!row) return null;
  const hide = async () => {
    if (await turnOff()) toast(`Hidden. Settings › ${pageName("machine")} turns it on.`);
    onDone();
  };
  return (
    <div role="group" aria-label="Search by meaning" className="flex items-center gap-3 border-t border-line px-3 py-2" data-testid="search-semantic">
      <SearchProgress row={row} />
      <div className="flex shrink-0 items-center gap-1.5 empty:hidden">
        {row.action && <Button size="sm" variant="primary" busy={busy === "on"} disabled={!!busy} onClick={() => void turnOn().then(onDone)}>{row.action}</Button>}
        {row.action === "Turn on" && <IconButton title="Do not offer it again" disabled={!!busy} onClick={() => void hide()}><X size={13} /></IconButton>}
      </div>
    </div>
  );
}
