// Dictation, offered where the first message is written (docs/adr/dictation-where-one-writes.md). It
// holds no step back, and a user who turned it down is not offered it again.

import { Mic, X } from "lucide-react";
import { dictationRow } from "@/lib/dictation";
import { isTauri } from "@/lib/native";
import type { SetupRow } from "@/lib/searchSetup";
import { declineDictation, downloadDictation, useDictation, useDictationStatus } from "@/state/dictation";
import { SetupProgress } from "../SetupProgress";
import { Button, IconButton } from "../ui";

/** What there is to offer, or to follow once taken; null once it is ready, turned down, or not for this window. */
export function useDictationOffer(): SetupRow | null {
  const status = useDictationStatus();
  const declined = useDictation((s) => s.declined);
  const row = isTauri && status ? dictationRow(status) : null;
  return row?.action && declined ? null : row;
}

/** `onDone`: what had the keyboard goes. Told at the press, not once the daemon answered: the user may be writing by then. */
export function DictationOffer({ row, onDone }: { row: SetupRow; onDone: () => void }) {
  const asking = useDictation((s) => s.asking);
  return (
    <div role="group" aria-label="Dictation" className="mt-3 flex items-center gap-3 px-4 py-1" data-testid="dictation-offer">
      <Mic size={16} className="shrink-0 text-muted" />
      <SetupProgress row={row} />
      {row.action && (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" busy={asking} onClick={() => { onDone(); void downloadDictation(); }}>{row.action}</Button>
          <IconButton title="Do not offer it again" onClick={() => { declineDictation(); onDone(); }}><X size={13} /></IconButton>
        </div>
      )}
    </div>
  );
}
