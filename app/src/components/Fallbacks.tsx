// The models to fall back on, in the order they are tried, when the first is not available: a
// sub-workspace's (Settings) and an automation's.

import type { AgentModels, LoadoutEntry } from "@chauffeur/protocol";
import { Plus } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { effectiveLoadout, moveEntry, nextFallback } from "@/lib/models";
import { useApp } from "@/state/app";
import { OrderButtons } from "./ModelFields";
import { Button } from "./ui";

export function Fallbacks({ primary, entries = [], catalog, change, field, most = Infinity }: {
  primary: LoadoutEntry;
  entries?: LoadoutEntry[];
  catalog: AgentModels[] | null;
  change: (entries: LoadoutEntry[]) => void;
  /** Where one is chosen. */
  field: (entry: LoadoutEntry, change: (entry: LoadoutEntry) => void) => ReactNode;
  /** How many there may be. */
  most?: number;
}) {
  const favorites = useApp((s) => s.loadout);
  const next = nextFallback(effectiveLoadout(favorites, catalog), catalog, [primary, ...entries]);
  const root = useRef<HTMLDivElement>(null);
  // Where the keyboard goes once the change shows, the first there is: with the line moved, or to what took its place.
  const follow = useRef<string[]>([]);
  useLayoutEffect(() => {
    const [to] = follow.current.flatMap((selector) => root.current?.querySelector<HTMLElement>(selector) ?? []);
    follow.current = [];
    to?.focus();
  });
  const set = (list: LoadoutEntry[], ...to: string[]) => {
    follow.current = to;
    change(list);
  };
  const line = (index: number, control: string) => `[data-fallback="${index}"] ${control}`;
  return (
    <div ref={root}>
      {entries.map((entry, index) => (
        <div key={index} data-fallback={index} className="mt-2 border-t border-line pt-2">
          <div className="flex items-center justify-between text-[12px] text-muted">
            Fallback {index + 1}
            <OrderButtons name={`fallback ${index + 1}`} index={index} length={entries.length}
              move={(to) => set(moveEntry(entries, index, to), line(to, `[title$="${to < index ? "up" : "down"}"]`), line(to, '[title^="Move"]'))}
              remove={() => set(entries.filter((_, i) => i !== index), line(index, '[title^="Remove"]'), line(index - 1, '[title^="Remove"]'), '[data-testid="add-fallback"]')} />
          </div>
          {field(entry, (value) => change(entries.map((old, i) => i === index ? value : old)))}
        </div>
      ))}
      {entries.length < most && (
        <Button size="sm" variant="ghost" className="mt-1 text-accent" data-testid="add-fallback" disabled={!next}
          onClick={() => next && set([...entries, next], line(entries.length, '[data-testid="model-field"]'), line(entries.length, '[data-testid="model-picker"]'))}>
          <Plus size={12} /> Add a fallback
        </Button>
      )}
    </div>
  );
}
