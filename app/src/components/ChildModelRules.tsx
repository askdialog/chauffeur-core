import type { AgentKind, AgentModels, ChildModelRule } from "@chauffeur/protocol";
import { ArrowRight, Pencil, Plus, X } from "lucide-react";
import { useState } from "react";
import { AGENTS, AGENT_NAMES, modelName, modelsOf } from "@/lib/models";
import { loadModels, useApp } from "@/state/app";
import { Button, Field, IconButton, inputClass } from "./ui";

type Choice = { agent: AgentKind; model?: string };

function label(catalog: AgentModels[] | null, choice: Choice) {
  const agent = AGENT_NAMES[choice.agent];
  return choice.model ? agent + " · " + modelName(catalog, { agent: choice.agent, model: choice.model }) : agent + " · All models";
}

function ModelField({ parent, value, catalog, change }: {
  parent?: boolean;
  value: Choice | null;
  catalog: AgentModels[] | null;
  change: (choice: Choice) => void;
}) {
  const choices = AGENTS.flatMap((agent) => {
    const models: Choice[] = modelsOf(catalog, agent).map(({ id }) => ({ agent, model: id }));
    if (parent) models.unshift({ agent });
    return models;
  });
  // Keep the saved label visible even when the provider is offline or retires a model.
  if (value && !choices.some((c) => c.agent === value.agent && c.model === value.model)) choices.push(value);
  const index = choices.findIndex((c) => c.agent === value?.agent && c.model === value?.model);
  return (
    <Field label={parent ? "When the parent uses" : "Start the child with"}>
      <select className={inputClass} value={index} onChange={(e) => change(choices[Number(e.target.value)])}>
        <option value={-1} disabled>{parent ? "Choose an agent or model" : "Choose a model"}</option>
        {choices.map((choice, i) => <option key={i} value={i}>{label(catalog, choice)}</option>)}
      </select>
    </Field>
  );
}

export function ChildModelRules({ rules, catalog, busy, save }: {
  rules: ChildModelRule[];
  catalog: AgentModels[] | null;
  busy: boolean;
  save: (rules: ChildModelRule[]) => Promise<boolean>;
}) {
  const [editor, setEditor] = useState<{ index: number; source: Choice | null; target: Choice | null } | null>(null);
  const loading = useApp((s) => s.modelsLoading);
  const source = editor?.source;
  const duplicate = source && rules.some((r, i) => i !== editor?.index && r.parent_agent === source.agent && r.parent_model === source.model);
  const submit = async () => {
    if (!editor || !source || !editor.target?.model || duplicate) return;
    const rule: ChildModelRule = { parent_agent: source.agent, parent_model: source.model, child_agent: editor.target.agent, child_model: editor.target.model };
    const next = [...rules];
    next[editor.index] = rule;
    if (await save(next)) setEditor(null);
  };
  return (
    <div className="space-y-2">
      {rules.length === 0 && !editor && (
        <p className="text-[12px] text-muted">No rules yet. Sub-workspaces use your usual model selection.</p>
      )}
      {rules.map((rule, index) => {
        const parent = { agent: rule.parent_agent, model: rule.parent_model };
        const child = { agent: rule.child_agent, model: rule.child_model };
        return (
          <div className="flex items-center gap-2 rounded-md border border-line px-2 py-1 text-[12px]" key={index}>
            <span className="min-w-0 flex-1">{label(catalog, parent)}</span>
            <ArrowRight size={13} className="shrink-0 text-faint" />
            <span className="min-w-0 flex-1">{label(catalog, child)}</span>
            <IconButton title="Edit rule" disabled={busy || !!editor} onClick={() => setEditor({ index, source: parent, target: child })}><Pencil size={12} /></IconButton>
            <IconButton title="Remove rule" disabled={busy || !!editor} onClick={() => void save(rules.filter((_, i) => i !== index))}><X size={13} /></IconButton>
          </div>
        );
      })}
      {editor ? (
        <fieldset disabled={busy} className="space-y-2 rounded-md border border-line p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <ModelField parent value={editor.source} catalog={catalog} change={(source) => setEditor({ ...editor, source })} />
            <ModelField value={editor.target} catalog={catalog} change={(target) => setEditor({ ...editor, target })} />
          </div>
          {!catalog?.some((agent) => agent.models.length > 0) && (
            <p className="text-[12px] text-muted">
              {loading ? "Loading available models…" : <>No models available. <button className="underline" onClick={() => void loadModels(true)}>Refresh models</button></>}
            </p>
          )}
          {duplicate && <p className="text-[12px] text-attention">A rule already exists for this parent.</p>}
          <div className="flex gap-2">
            <Button size="sm" disabled={!source || !editor.target || !!duplicate} onClick={() => void submit()}>Save rule</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditor(null)}>Cancel</Button>
          </div>
        </fieldset>
      ) : (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditor({ index: rules.length, source: null, target: null })}>
          <Plus size={12} /> Add a rule
        </Button>
      )}
      {rules.length > 0 && (
        <p className="text-[11.5px] text-faint">A model-specific rule takes priority over an agent-wide rule. You can override either when creating a sub-workspace.</p>
      )}
    </div>
  );
}
