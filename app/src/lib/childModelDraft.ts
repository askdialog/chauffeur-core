import type { AgentKind, AgentModels, ChildModelRule, ChildModelSettings, LoadoutEntry } from "@chauffeur/protocol";
import { findModel } from "./models";

export type ChildDraft = Omit<ChildModelSettings, "rules"> & { rules: Partial<ChildModelRule>[] };

export function modelKey(catalog: AgentModels[] | null, agent: AgentKind, model?: string) {
  return JSON.stringify([agent, model && (findModel(catalog, agent, model)?.id ?? model)]);
}

export function validateChildren(draft: ChildDraft, catalog: AgentModels[] | null): ChildModelSettings | string {
  const repeats = (primary: LoadoutEntry, fallbacks: LoadoutEntry[] = []) => {
    const keys = [primary, ...fallbacks].map(({ agent, model }) => modelKey(catalog, agent, model));
    return new Set(keys).size !== keys.length;
  };
  const duplicate = "Choose a different model for each fallback and the primary model.";
  if (draft.default && repeats(draft.default, draft.fallbacks)) return duplicate;
  if (!draft.default && draft.fallbacks?.length) return "Choose a default model before adding fallbacks.";
  const parents = new Set<string>();
  const rules: ChildModelRule[] = [];
  for (const rule of draft.rules) {
    const { parent_agent, child_agent, child_model } = rule;
    if (!parent_agent || !child_agent || !child_model) return "Choose a parent and a child model for each exception.";
    const key = modelKey(catalog, parent_agent, rule.parent_model);
    if (parents.has(key)) return "A rule already exists for this parent. Choose another parent or remove the exception.";
    parents.add(key);
    if (repeats({ agent: child_agent, model: child_model, fast: false }, rule.fallbacks)) return duplicate;
    rules.push({ ...rule, parent_agent, child_agent, child_model });
  }
  return { ...draft, rules };
}
