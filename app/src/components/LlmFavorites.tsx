import type { LoadoutEntry } from "@chauffeur/protocol";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useState } from "react";
import { kbd } from "@/lib/keys";
import { effectiveLoadout, modelName, moveEntry, searchModels, toEntry, withModel } from "@/lib/models";
import { loadLoadout, saveLoadout, useApp } from "@/state/app";
import { AgentIcon } from "./AgentIcon";
import { ModelOptions, ModelSummary, OrderButtons } from "./ModelFields";
import { Button, inputClass } from "./ui";

/** The favorites, each with its effort and speed: Settings › Agents & models, and its order the picker's. */
export function LlmFavorites({ busy }: { busy: boolean }) {
  const catalog = useApp((s) => s.models);
  const saved = useApp((s) => s.loadout);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(-1);
  const entries = effectiveLoadout(saved, catalog);
  const hits = searchModels(catalog, query);
  const persist = async (next: LoadoutEntry[], open: number) => {
    setSaving(true);
    try {
      if (!await saveLoadout(next)) return;
      setExpanded(open);
      setAdding(false);
      setQuery("");
    } finally {
      setSaving(false);
    }
  };
  return (
    <fieldset disabled={busy || saving} className="min-w-0" data-testid="favorites">
      <div className="mb-2 flex items-center justify-between gap-3">
        <p className="text-[12px] text-muted">Shortcuts in the model picker. Reordering won’t change your defaults.</p>
        <Button size="sm" variant="ghost" disabled={!saved || !catalog?.some(({ models }) => models.length)} onClick={() => {
          setQuery("");
          setAdding(!adding);
        }}>
          <Plus size={12} /> Add
        </Button>
      </div>
      {adding && (
        <div className="mb-2 space-y-2 rounded-lg border border-line p-3">
          <input aria-label="Search models to add" placeholder="Search models…" className={inputClass}
            value={query} onChange={(event) => setQuery(event.target.value)} />
          <div className="max-h-40 overflow-y-auto">
            {hits.map(({ agent, model }) => (
              <button key={`${agent}:${model.id}`} type="button"
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] text-muted hover:bg-hover hover:text-fg"
                onClick={() => {
                  const entry = toEntry(catalog, withModel(null, agent, model));
                  if (entry) void persist([...entries, entry], entries.length);
                }}>
                <AgentIcon agent={agent} size={12} /> {model.name}
              </button>
            ))}
            {!hits.length && <p className="text-[12px] text-muted">No model matches.</p>}
          </div>
        </div>
      )}
      {!saved ? <Button size="sm" onClick={() => void loadLoadout()}>Reload favorites</Button> :
        !entries.length ? <p className="text-muted">No favorites yet. Add a model for quick access.</p> : (
          <div className="divide-y divide-line rounded-lg border border-line">
            {entries.map((entry, index) => {
              const name = modelName(catalog, entry);
              const open = expanded === index;
              return (
                <div key={index} data-testid={`llm-favorite-${index}`}>
                  <div className="flex items-center gap-2 px-2.5 py-1">
                    <kbd className="text-[11.5px] text-muted">{index < 9 ? kbd(`⌃⌘${index + 1}`) : index + 1}</kbd>
                    <button className="flex min-w-0 flex-1 items-center gap-2 rounded p-1 hover:bg-hover"
                      aria-expanded={open} onClick={() => setExpanded(open ? -1 : index)}>
                      <ModelSummary entry={entry} catalog={catalog} />
                      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    <OrderButtons name={name} index={index} length={entries.length}
                      move={(to) => void persist(moveEntry(entries, index, to), open ? to : -1)}
                      remove={entries.length > 1 ? () => void persist(entries.filter((_, i) => i !== index), -1) : undefined} />
                  </div>
                  {open && <div className="flex items-end gap-4 pb-2 pl-11">
                    <ModelOptions prefix="favorite" entry={entry} catalog={catalog}
                      change={(value) => void persist(entries.map((old, i) => i === index ? value : old), index)} />
                  </div>}
                </div>
              );
            })}
          </div>
        )}
    </fieldset>
  );
}
