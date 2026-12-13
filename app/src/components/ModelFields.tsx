import type { AgentKind, AgentModels, LoadoutEntry } from "@chauffeur/protocol";
import { ArrowDown, ArrowUp, X, Zap } from "lucide-react";
import { AGENTS, AGENT_NAMES, effortLabel, findModel, modelName, modelsOf } from "@/lib/models";
import { AgentIcon } from "./AgentIcon";
import { IconButton, inputClass, Toggle } from "./ui";

type Choice = { agent: AgentKind; model?: string };
type Catalog = AgentModels[] | null;

export function ModelSummary({ entry, catalog }: { entry: LoadoutEntry; catalog: Catalog }) {
  const effort = entry.effort ?? findModel(catalog, entry.agent, entry.model)?.default_effort;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <AgentIcon agent={entry.agent} size={16} className="shrink-0" />
      <span className="truncate">{modelName(catalog, entry)}</span>
      {effort && <span className="shrink-0 text-[11.5px] text-muted">{effortLabel(effort)}</span>}
      {entry.fast && <Zap size={12} aria-label="Fast" className="shrink-0 text-accent" />}
    </span>
  );
}

export function ModelField({ label, parent, value, catalog, change, inherit }: {
  label: string;
  parent?: boolean;
  value?: Choice;
  catalog: Catalog;
  change: (choice?: Choice) => void;
  inherit?: string;
}) {
  const choices = AGENTS.flatMap((agent) => {
    const models: Choice[] = modelsOf(catalog, agent).map(({ id }) => ({ agent, model: id }));
    if (parent) models.unshift({ agent });
    return models;
  });
  const matches = (c: Choice) => c.agent === value?.agent && c.model === value.model;
  // A retired model or an offline provider must not silently change a saved choice.
  if (value && !choices.some(matches)) choices.push(value);
  return (
    <label className="min-w-0 flex-1 text-[11.5px] text-muted">
      {label}
      <select className={inputClass + " mt-1 block !h-8"} value={choices.findIndex(matches)}
        onChange={(e) => change(choices[Number(e.target.value)])}>
        <option value={-1} disabled={!inherit}>{inherit ?? (parent ? "Choose an agent or model" : "Choose a model")}</option>
        {choices.map(({ agent, model }, i) => (
          <option key={i} value={i}>{AGENT_NAMES[agent]} · {model ? modelName(catalog, { agent, model }) : parent ? "All models" : "Agent default"}</option>
        ))}
      </select>
    </label>
  );
}

type OptionsProps = {
  entry: LoadoutEntry;
  catalog: Catalog;
  change: (entry: LoadoutEntry) => void;
  prefix?: "favorite" | "child";
};

export function ModelOptions({ entry, catalog, change, prefix }: OptionsProps) {
  const model = findModel(catalog, entry.agent, entry.model);
  const name = modelName(catalog, entry);
  const efforts = model?.efforts ?? [];
  return (
    <>
      <label className="text-[11.5px] text-muted">
        Reasoning effort
        <select data-testid={prefix && prefix + "-effort"} aria-label={`Reasoning effort for ${name}`}
          className={inputClass + " mt-1 block !h-8 !w-40 !px-1.5"} disabled={!efforts.length && !entry.effort}
          value={entry.effort ?? ""} onChange={(e) => change({ ...entry, effort: e.target.value || undefined })}>
          <option value="">{model?.default_effort ? `Default (${effortLabel(model.default_effort)})` : "Default"}</option>
          {entry.effort && !efforts.includes(entry.effort) && <option value={entry.effort}>{effortLabel(entry.effort)}</option>}
          {efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
        </select>
      </label>
      <button type="button" className="flex h-8 items-center gap-1.5 rounded px-1 text-[12px] text-accent hover:bg-hover disabled:text-muted"
        aria-label={`Fast mode for ${name}`} role="switch" aria-checked={entry.fast} data-testid={prefix && prefix + "-fast"}
        title={model?.supports_fast ? "Faster responses, more usage" : "Fast mode is unavailable for this model"}
        disabled={!model?.supports_fast && !entry.fast} onClick={() => change({ ...entry, fast: !entry.fast })}>
        <Zap size={12} /> Fast <Toggle on={entry.fast} />
      </button>
    </>
  );
}

export function EntryFields({ entry, catalog, change, label, inherit, prefix }: Omit<OptionsProps, "entry" | "change"> & {
  entry?: LoadoutEntry;
  change: (entry?: LoadoutEntry) => void;
  label: string;
  inherit?: string;
}) {
  return (
    <div className="flex min-w-0 items-end gap-2">
      {entry && <AgentIcon agent={entry.agent} className="mb-2 shrink-0" />}
      <ModelField label={label} catalog={catalog} value={entry} inherit={inherit}
        change={(choice) => change(choice?.model ? { agent: choice.agent, model: choice.model, fast: false } : undefined)} />
      {entry && <ModelOptions entry={entry} catalog={catalog} change={change} prefix={prefix} />}
    </div>
  );
}

export function OrderButtons({ name, index, length, move, remove }: {
  name: string;
  index: number;
  length: number;
  move: (to: number) => void;
  remove?: () => void;
}) {
  return (
    <span className="flex shrink-0 gap-1">
      {index > 0 && <IconButton title={`Move ${name} up`} onClick={() => move(index - 1)}><ArrowUp size={13} /></IconButton>}
      {index + 1 < length && <IconButton title={`Move ${name} down`} onClick={() => move(index + 1)}><ArrowDown size={13} /></IconButton>}
      {remove && <IconButton title={`Remove ${name}`} onClick={remove}><X size={13} /></IconButton>}
    </span>
  );
}
