import type { AgentModels, ChildModelRule, LoadoutEntry } from "@chauffeur/protocol";
import { ArrowRight, ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import { useState } from "react";
import type { ChildDraft } from "@/lib/childModelDraft";
import { AGENT_SHORT_NAMES, modelName } from "@/lib/models";
import { Fallbacks } from "./Fallbacks";
import { EntryFields, ModelField, ModelOptions } from "./ModelFields";
import { Button, IconButton, Toggle } from "./ui";

function ChildFallbacks({ primary, entries = [], catalog, change }: {
  primary: LoadoutEntry;
  entries?: LoadoutEntry[];
  catalog: AgentModels[] | null;
  change: (entries: LoadoutEntry[]) => void;
}) {
  const [next] = entries;
  const agent = AGENT_SHORT_NAMES[primary.agent];
  return (
    <>
      <Fallbacks primary={primary} entries={entries} catalog={catalog} change={change}
        field={(entry, set) => <EntryFields label="Model" catalog={catalog} entry={entry} change={(value) => value && set(value)} />} />
      {next && (
        <details className="mt-1 text-[11.5px] text-muted">
          <summary className="cursor-pointer">Preview in child chat</summary>
          {/* Two models of one agent share its limits. */}
          <p className="mt-1 text-fg">
            Used {modelName(catalog, next)}: {next.agent === primary.agent ? `${agent} does not offer ${modelName(catalog, primary)}` : `${agent}'s weekly limit is reached`}
          </p>
          If the model is unavailable at launch, fallbacks are tried in order.
        </details>
      )}
    </>
  );
}

export function ChildModelRules({ value, catalog, change, inherit, chat }: {
  value: ChildDraft;
  catalog: AgentModels[] | null;
  change: (draft: ChildDraft) => void;
  inherit: string;
  chat?: LoadoutEntry;
}) {
  const { rules, enabled } = value;
  const primary = value.default ?? chat;
  const [expanded, setExpanded] = useState(rules.length > 0);
  const replace = (index: number, patch: Partial<ChildModelRule>) =>
    change({ ...value, rules: rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  return (
    <div className="space-y-2">
      <div className="rounded-lg border border-line px-3 py-2">
        <ModelField label="Default for all parents" catalog={catalog} value={value.default} inherit={inherit}
          change={(choice) => change({ ...value,
            default: choice?.model ? { agent: choice.agent, model: choice.model, fast: false } : undefined,
            fallbacks: choice ? value.fallbacks : undefined,
          })} />
        {!value.default && (
          <p className="mt-1 text-[11.5px] text-muted">
            {primary ? "Editing these options or adding a fallback pins the current model for sub-workspaces."
              : "Choose a model to set reasoning effort, Fast mode and fallbacks."}
          </p>
        )}
        {primary && <>
          <div className="mt-2 flex items-end gap-3">
            <ModelOptions prefix="child" entry={primary} catalog={catalog}
              change={(entry) => change({ ...value, default: entry })} />
          </div>
          <ChildFallbacks primary={primary} entries={value.fallbacks} catalog={catalog}
            change={(entries) => change({ ...value, default: primary, fallbacks: entries.length ? entries : undefined })} />
        </>}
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
            <div key={index} role="group" aria-label={`Parent exception ${index + 1}`} className="rounded-lg border border-line px-3 py-2">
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
                <ChildFallbacks primary={entry} entries={rule.fallbacks} catalog={catalog}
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
