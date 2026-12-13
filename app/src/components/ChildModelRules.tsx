import type { AgentModels, ChildModelRule, LoadoutEntry } from "@chauffeur/protocol";
import { ArrowRight, ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import { useState } from "react";
import { type ChildDraft, modelKey } from "@/lib/childModelDraft";
import { modelName, moveEntry, searchModels } from "@/lib/models";
import { EntryFields, ModelField, ModelOptions, ModelSummary, OrderButtons } from "./ModelFields";
import { Button, IconButton, Toggle } from "./ui";

function Fallbacks({ primary, entries = [], catalog, change }: {
  primary: LoadoutEntry;
  entries?: LoadoutEntry[];
  catalog: AgentModels[] | null;
  change: (entries: LoadoutEntry[]) => void;
}) {
  const used = [primary, ...entries].map(({ agent, model }) => modelKey(catalog, agent, model));
  const next = searchModels(catalog, "").find(({ agent, model }) => !used.includes(modelKey(catalog, agent, model.id)));
  return (
    <>
      {entries.map((entry, index) => (
        <div key={index} className="mt-2 border-t border-line pt-2">
          <div className="flex items-center justify-between text-[12px] text-muted">
            Fallback {index + 1}
            <OrderButtons name={`fallback ${index + 1}`} index={index} length={entries.length}
              move={(to) => change(moveEntry(entries, index, to))}
              remove={() => change(entries.filter((_, i) => i !== index))} />
          </div>
          <EntryFields label="Model" catalog={catalog} entry={entry} change={(value) => {
            if (value) change(entries.map((old, i) => i === index ? value : old));
          }} />
        </div>
      ))}
      <Button size="sm" variant="ghost" className="mt-1 text-accent" data-testid="add-fallback" disabled={!next}
        onClick={() => next && change([...entries, { agent: next.agent, model: next.model.id, fast: false }])}>
        <Plus size={12} /> Add fallback
      </Button>
      {entries.length > 0 && (
        <details className="mt-1 text-[11.5px] text-muted">
          <summary className="cursor-pointer">Preview in child chat</summary>
          <div className="mt-1 flex flex-wrap items-center gap-1 text-fg">
            <ModelSummary entry={entries[0]} catalog={catalog} /> · {modelName(catalog, primary)} quota reached. Using fallback.
          </div>
          If the model is unavailable at launch, fallbacks are tried in order.
        </details>
      )}
    </>
  );
}

export function ChildModelRules({ value, catalog, change, inherit }: {
  value: ChildDraft;
  catalog: AgentModels[] | null;
  change: (draft: ChildDraft) => void;
  inherit: string;
}) {
  const { rules, enabled } = value;
  const [expanded, setExpanded] = useState(rules.length > 0);
  const replace = (index: number, patch: Partial<ChildModelRule>) =>
    change({ ...value, rules: rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  return (
    <div className="space-y-2">
      <div className="rounded-lg border border-line px-3 py-2">
        <EntryFields label="Default for all parents" prefix="child" catalog={catalog} entry={value.default} inherit={inherit}
          change={(entry) => change({ ...value, default: entry, fallbacks: entry ? value.fallbacks : undefined })} />
        {value.default && <Fallbacks primary={value.default} entries={value.fallbacks} catalog={catalog}
          change={(entries) => change({ ...value, fallbacks: entries.length ? entries : undefined })} />}
      </div>
      <button className="flex w-full items-center gap-2 rounded py-1 text-muted hover:text-fg" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />} Parent exceptions
        <span className="ml-auto text-[11.5px]">{rules.length ? `${rules.length} rule${rules.length > 1 ? "s" : ""}` : "Optional"}</span>
      </button>
      {expanded && <>
        {rules.map((rule, index) => {
          const entry = rule.child_agent && rule.child_model
            ? { agent: rule.child_agent, model: rule.child_model, effort: rule.effort, fast: rule.fast ?? false } : undefined;
          return (
            <div key={index} className="rounded-lg border border-line px-3 py-2">
              <div className="flex items-end gap-2">
                <ModelField parent label="When the parent uses" catalog={catalog}
                  value={rule.parent_agent && { agent: rule.parent_agent, model: rule.parent_model }}
                  change={(choice) => replace(index, { parent_agent: choice?.agent, parent_model: choice?.model })} />
                <ArrowRight size={13} className="mb-2 text-muted" />
                <ModelField label="Start the child with" catalog={catalog} value={entry}
                  change={(choice) => replace(index, { child_agent: choice?.agent, child_model: choice?.model, effort: undefined, fast: false })} />
                <IconButton title="Remove exception" className="mb-1"
                  onClick={() => change({ ...value, rules: rules.filter((_, i) => i !== index) })}><X size={13} /></IconButton>
              </div>
              {entry && <>
                <div className="mt-2 flex items-end gap-3">
                  <ModelOptions entry={entry} catalog={catalog} change={({ effort, fast }) => replace(index, { effort, fast })} />
                </div>
                <Fallbacks primary={entry} entries={rule.fallbacks} catalog={catalog}
                  change={(entries) => replace(index, { fallbacks: entries.length ? entries : undefined })} />
              </>}
            </div>
          );
        })}
        <Button size="sm" variant="ghost" data-testid="add-exception" className="text-accent" onClick={() => change({ ...value, rules: [...rules, {}] })}>
          <Plus size={12} /> Add exception
        </Button>
        <p className="text-[11.5px] text-muted">A specific parent model takes priority over an agent-wide rule.</p>
      </>}
      {(value.default || rules.length > 0) && (
        <button role="switch" aria-checked={enabled} className="flex w-full items-center justify-between py-1 text-left"
          onClick={() => change({ ...value, enabled: !enabled })}>
          <span>Use these settings{!enabled && <span className="block text-[11.5px] text-muted">Saved but inactive. Sub-workspaces follow new chats.</span>}</span>
          <Toggle on={enabled} />
        </button>
      )}
    </div>
  );
}
