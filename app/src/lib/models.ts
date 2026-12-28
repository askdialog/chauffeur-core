// The model picker's logic: what a chat runs on (agent, model, effort, fast), matched against the
// agents' catalogs and the user's loadout of favorites.

import type { AgentKind, AgentModel, AgentModels, LoadoutEntry } from "@chauffeur/protocol";
import { triedRank } from "./localModels";

/** What a chat runs on. A null model or effort is the agent's default. */
export type ModelChoice = {
  agent: AgentKind;
  model: string | null;
  effort: string | null;
  fast: boolean;
  /** A chat's own switch, never part of a favorite: Claude plans multi-agent workflows on its own. */
  ultracode?: boolean;
};

export const AGENT_NAMES: Record<AgentKind, string> = { claude: "Claude Code", codex: "Codex", vibe: "Mistral Vibe" };

/** Every agent, in the order the app lists them. */
export const AGENTS: AgentKind[] = ["claude", "codex", "vibe"];

/** The agents' short names, as a sentence names them ("Codex reads…"). */
export const AGENT_SHORT_NAMES: Record<AgentKind, string> = { claude: "Claude", codex: "Codex", vibe: "Vibe" };

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function modelsOf(catalog: AgentModels[] | null, agent: AgentKind): AgentModel[] {
  return catalog?.find((c) => c.agent === agent)?.models ?? [];
}

/**
 * The catalog entry for a chat's model: by id, or by the id it resolves to (a chat reports
 * `claude-opus-5-5` once its session started on `opus`). A null model is the agent's default.
 */
export function findModel(catalog: AgentModels[] | null, agent: AgentKind, model: string | null): AgentModel | null {
  const models = modelsOf(catalog, agent);
  if (!model) return models.find((m) => m.is_default) ?? null;
  return models.find((m) => m.id === model) ?? models.find((m) => m.resolved === model) ?? null;
}

/** A model Ollama runs on the workspace's machine: a Codex model the daemon names `ollama/<name>`. */
export function isLocalModel(model: string | null | undefined): boolean {
  return model?.startsWith("ollama/") ?? false;
}

/** The name to show for a choice, even before the catalog is known. */
export function modelName(catalog: AgentModels[] | null, choice: Pick<ModelChoice, "agent" | "model">): string {
  const found = findModel(catalog, choice.agent, choice.model);
  if (found) return found.name;
  if (choice.model) return choice.model;
  return `${AGENT_NAMES[choice.agent]} default`;
}

/** What tells a model from another, named by its id or by the one it resolves to; empty, it is its agent's default. */
export function modelKey(catalog: AgentModels[] | null, agent: AgentKind, model?: string): string {
  return JSON.stringify([agent, model === undefined ? undefined : (findModel(catalog, agent, model)?.id ?? model)]);
}

/** The effort shown for a choice: its own, else the model's default when the agent says. */
export function shownEffort(catalog: AgentModels[] | null, choice: ModelChoice): string | null {
  if (choice.effort) return choice.effort;
  return findModel(catalog, choice.agent, choice.model)?.default_effort ?? null;
}

/** Moving to another model keeps the effort, fast mode and ultracode when the new model has them. */
export function withModel(choice: ModelChoice | null, agent: AgentKind, model: AgentModel): ModelChoice {
  const effort =
    choice?.effort && model.efforts.includes(choice.effort) ? choice.effort : (model.default_effort ?? null);
  return {
    agent,
    model: model.id,
    effort: model.efforts.length > 0 ? effort : null,
    fast: model.supports_fast && (choice?.fast ?? false),
    ...(choice?.ultracode && supportsUltracode(agent, model) && { ultracode: true }),
  };
}

/** Claude Code offers ultracode on the models that take `xhigh`; its catalog does not say it apart. */
export function supportsUltracode(agent: AgentKind, model: AgentModel | null): boolean {
  return agent === "claude" && !!model?.efforts.includes("xhigh");
}

/** Moving to a favorite takes its settings, and keeps ultracode when its model has it. */
export function withEntry(catalog: AgentModels[] | null, choice: ModelChoice, entry: LoadoutEntry): ModelChoice {
  const model = findModel(catalog, entry.agent, entry.model);
  return { ...fromEntry(entry), ...(choice.ultracode && supportsUltracode(entry.agent, model) && { ultracode: true }) };
}

/** The next effort level of the model, wrapping around. */
export function cycleEffort(catalog: AgentModels[] | null, choice: ModelChoice): ModelChoice {
  const model = findModel(catalog, choice.agent, choice.model);
  const efforts = model?.efforts ?? [];
  if (efforts.length === 0) return choice;
  const current = shownEffort(catalog, choice);
  const index = current ? efforts.indexOf(current) : -1;
  return { ...choice, effort: efforts[(index + 1) % efforts.length] ?? null };
}

export function fromEntry(entry: LoadoutEntry): ModelChoice {
  return { agent: entry.agent, model: entry.model, effort: entry.effort ?? null, fast: entry.fast ?? false };
}

export function toEntry(catalog: AgentModels[] | null, choice: ModelChoice): LoadoutEntry | null {
  const model = findModel(catalog, choice.agent, choice.model);
  const id = model?.id ?? choice.model;
  if (!id) return null;
  return { agent: choice.agent, model: id, effort: choice.effort ?? undefined, fast: choice.fast };
}

/** Whether a choice is this loadout entry (the same model, effort and speed). */
export function isEntry(catalog: AgentModels[] | null, entry: LoadoutEntry, choice: ModelChoice): boolean {
  if (entry.agent !== choice.agent || (entry.fast ?? false) !== choice.fast) return false;
  const a = findModel(catalog, entry.agent, entry.model);
  const b = findModel(catalog, choice.agent, choice.model);
  const sameModel = a && b ? a.id === b.id : entry.model === choice.model;
  return sameModel && (entry.effort ?? null) === shownEffort(catalog, choice);
}

/** Until the user saves a loadout: each agent's default model at a sensible effort. */
export function defaultLoadout(catalog: AgentModels[] | null): LoadoutEntry[] {
  const entries: LoadoutEntry[] = [];
  for (const agent of AGENTS) {
    const model = findModel(catalog, agent, null);
    if (!model) continue;
    const effort = model.default_effort ?? (model.efforts.includes("high") ? "high" : undefined);
    entries.push({ agent, model: model.id, effort, fast: false });
  }
  return entries;
}

/** The loadout in effect: the saved one, else the default one. */
export function effectiveLoadout(saved: LoadoutEntry[] | null, catalog: AgentModels[] | null): LoadoutEntry[] {
  return saved && saved.length > 0 ? saved : defaultLoadout(catalog);
}

/**
 * The loadout another machine can run: the saved entries its catalog has (by model, or the
 * agent's default when an entry names none), else its own defaults.
 */
export function loadoutIn(saved: LoadoutEntry[] | null, catalog: AgentModels[] | null): LoadoutEntry[] {
  const runnable = (saved ?? []).filter((entry) => findModel(catalog, entry.agent, entry.model) != null);
  return runnable.length > 0 ? runnable : defaultLoadout(catalog);
}

/** Existing installations use their first favorite until they choose a separate default. */
export function initialChoice(loadout: LoadoutEntry[], preferred?: LoadoutEntry): ModelChoice {
  const first = preferred ?? loadout[0];
  return first ? fromEntry(first) : { agent: "claude", model: null, effort: null, fast: false };
}

/** A transferred workspace can only start a chat on a model offered by its host. */
export function newChatChoice(saved: LoadoutEntry[] | null, catalog: AgentModels[] | null, preferred: LoadoutEntry | undefined, remote: boolean) {
  if (!remote) return initialChoice(effectiveLoadout(saved, catalog), preferred);
  const available = preferred && findModel(catalog, preferred.agent, preferred.model);
  return initialChoice(loadoutIn(saved, catalog), available ? preferred : undefined);
}

/** The choice a design chat starts with: the first loadout entry of its agent (Claude Code unless
 * it is designed from a chat of another agent), else that agent's own default. */
export function designChoice(loadout: LoadoutEntry[], agent: AgentKind = "claude"): ModelChoice {
  const first = loadout.find((entry) => entry.agent === agent);
  return first ? fromEntry(first) : { agent, model: null, effort: null, fast: false };
}

export type SearchHit = { agent: AgentKind; model: AgentModel };

/** Every model of every agent whose name, id or description holds each word of the query. */
export function searchModels(catalog: AgentModels[] | null, query: string): SearchHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: SearchHit[] = [];
  for (const { agent, models } of catalog ?? []) {
    for (const model of models) {
      const haystack = `${model.name} ${model.id} ${model.description} ${AGENT_NAMES[agent]}`.toLowerCase();
      if (words.every((word) => haystack.includes(word))) hits.push({ agent, model });
    }
  }
  // The local ones are a group of their own in the picker, after every agent's.
  const local = (hit: SearchHit) => isLocalModel(hit.model.id);
  return [...hits.filter((hit) => !local(hit)), ...hits.filter(local).sort((a, b) => triedRank(a.model.id) - triedRank(b.model.id))];
}

/**
 * The model to fall back on next, when those already `tried` are not available: of an agent not
 * tried yet when there is one, whose limits and login are its own; a favorite before the others,
 * and an agent's default before the rest of its models.
 */
export function nextFallback(favorites: LoadoutEntry[], catalog: AgentModels[] | null, tried: Pick<LoadoutEntry, "agent" | "model">[]): LoadoutEntry | null {
  const known = tried.map(({ agent, model }) => modelKey(catalog, agent, model));
  const offered = [...favorites, ...defaultLoadout(catalog), ...searchModels(catalog, "").map(({ agent, model }) => ({ agent, model: model.id, fast: false }))].filter(
    ({ agent, model }) => findModel(catalog, agent, model) && !known.includes(modelKey(catalog, agent, model)),
  );
  return offered.find(({ agent }) => !tried.some((one) => one.agent === agent)) ?? offered[0] ?? null;
}

export function moveEntry<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item as T);
  return next;
}
