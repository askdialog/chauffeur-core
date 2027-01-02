import type { AgentKind, AgentModels, LoadoutEntry } from "@chauffeur/protocol";
import { ArrowDown, ArrowUp, X, Zap } from "lucide-react";
import { AGENTS, AGENT_NAMES, effortLabel, findModel, modelName, modelsOf } from "@/lib/models";
import { AgentIcon } from "./AgentIcon";
import { cx, IconButton, Select, selectFieldClass, Toggle } from "./ui";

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
  const picked = choices.findIndex(matches);
  const options = choices.map(({ agent, model }, i) => ({
    value: String(i),
    label: `${AGENT_NAMES[agent]} · ${model ? modelName(catalog, { agent, model }) : parent ? "All models" : "Agent default"}`,
  }));
  if (inherit) options.unshift({ value: "-1", label: inherit });
  return (
    <div className="min-w-0 flex-1 text-[11.5px] text-muted">
      {label}
      <Select title={label} className={cx(selectFieldClass, "mt-1 !h-8")} width={320} value={String(picked)} options={options}
        shown={picked < 0 ? { label: inherit ?? (parent ? "Choose an agent or model" : "Choose a model") } : undefined}
        onChange={(i) => change(choices[Number(i)])} testId="model-field" />
    </div>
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
      <div className="text-[11.5px] text-muted">
        Reasoning effort
        <Select testId={prefix && prefix + "-effort"} title={`Reasoning effort for ${name}`} className={cx(selectFieldClass, "mt-1 !h-8 !w-40")} width={180}
          disabled={!efforts.length && !entry.effort} value={entry.effort ?? ""}
          options={[
            { value: "", label: model?.default_effort ? `Default (${effortLabel(model.default_effort)})` : "Default" },
            ...(entry.effort && !efforts.includes(entry.effort) ? [entry.effort, ...efforts] : efforts).map((effort) => ({ value: effort, label: effortLabel(effort) })),
          ]}
          onChange={(effort) => change({ ...entry, effort: effort || undefined })} />
      </div>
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
