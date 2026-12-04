import type { AgentModels, ChatInfo, ChildModelSettings } from "@chauffeur/protocol";
import { findModel, type ModelChoice } from "./models";

/** Resolve in the same order as workspace.create. An unnamed parent model only matches an agent-wide rule. */
export function childWorkspaceRule(settings: ChildModelSettings | undefined, parent: Pick<ChatInfo, "agent" | "model"> | null, catalog: AgentModels[] | null) {
  if (!settings?.enabled || !parent) return;
  const rules = settings.rules.filter((rule) => rule.parent_agent === parent.agent);
  if (parent.model) {
    const exact = rules.find((rule) => rule.parent_model === parent.model);
    if (exact) return exact;
    const model = findModel(catalog, parent.agent, parent.model);
    if (model) {
      const resolved = model.resolved ?? model.id;
      const alias = rules.find((rule) => {
        if (!rule.parent_model) return false;
        const entry = findModel(catalog, parent.agent, rule.parent_model);
        return (entry?.resolved ?? entry?.id ?? rule.parent_model) === resolved;
      });
      if (alias) return alias;
    }
  }
  return rules.find((rule) => !rule.parent_model);
}

/** For an automatic rule the daemon supplies the model. Otherwise preserve the form's loadout or explicit pick. */
export function creationModelFields(choice: ModelChoice, automaticRule: boolean) {
  return automaticRule ? {} : {
    agent: choice.agent,
    model: choice.model ?? undefined,
    effort: choice.effort ?? undefined,
    fast: choice.fast || undefined,
  };
}
