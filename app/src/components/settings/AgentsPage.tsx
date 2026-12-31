// Settings › Agents & models: what new chats start with, what the agents may do, and the memory
// they hold.

import type { ChildModelSettings, LoadoutEntry } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { type ChildDraft, validateChildren } from "@/lib/childModelDraft";
import { together } from "@/lib/essentials";
import { AGENT_SHORT_NAMES, AGENTS, effectiveLoadout, initialChoice, modelName, toEntry } from "@/lib/models";
import { plural } from "@/lib/reviews";
import { idleText, memoryText, settingOf } from "@/lib/settings";
import { client, loadLoadout, loadModels, openSettings, useApp } from "@/state/app";
import { ChildModelRules } from "../ChildModelRules";
import { CodexCliSettings } from "../CodexUpdate";
import { LlmFavorites } from "../LlmFavorites";
import { LocalModelsSettings } from "../LocalModelsSettings";
import { ModelPicker } from "../ModelPicker";
import { Button, Spinner } from "../ui";
import { Choice, heldText, OpenPanel, Row, Switch, useSettings } from "./Row";
import { useAsked } from "./useAsked";

/** The models' names, the favorites and what new chats start with, read once a setting shows them. */
export function useModels() {
  const catalog = useApp((s) => s.models);
  const saved = useApp((s) => s.loadout);
  useEffect(() => {
    if (!catalog) void loadModels();
  }, [catalog]);
  useEffect(() => {
    if (!saved) void loadLoadout();
  }, [saved]);
  // Until they are read, none is taken for the default model.
  const favorites = saved ? effectiveLoadout(saved, catalog) : [];
  // Chosen, or kept as it was when the favorites were put in another order (`saveLoadout`).
  const chat = useApp((s) => s.chatDefault) ?? favorites[0];
  return { catalog, favorites, chat };
}

/** A model setting's control: its own choice, or what new chats start with while it follows them. */
export function ModelControl({ id, own, chatDefault, onChange }: {
  id: string;
  own: LoadoutEntry | undefined;
  /** What new chats start with; absent, `own` is that setting. */
  chatDefault?: LoadoutEntry | null;
  onChange: (entry: LoadoutEntry) => void;
}) {
  const { catalog, chat } = useModels();
  const entry = own ?? chatDefault ?? chat;
  const inherited = chatDefault !== undefined && !own ? "Same as new chats" : entry ? undefined : "Agent default";
  return (
    <span className="max-w-60 [&>button]:!h-7 [&>button]:border-line-strong [&>button]:!bg-panel" data-testid={id}>
      <ModelPicker field value={initialChoice([], entry)} inherited={inherited} onChange={(choice) => {
        const picked = toEntry(catalog, choice);
        if (picked) onChange(picked);
      }} />
    </span>
  );
}

/** What new chats and workspaces start with: on its page and in Essentials. */
export function DefaultModel() {
  const { now, update } = useSettings();
  return <ModelControl id="chat-default" own={now.settings.chat_default} onChange={(chat_default) => void update({ chat_default })} />;
}

/** Why models are missing where the user chooses among them. */
function MissingModels() {
  const catalog = useApp((s) => s.models);
  const loading = useApp((s) => s.modelsLoading);
  const silent = (catalog ?? []).filter(({ error }) => error).map(({ agent }) => AGENT_SHORT_NAMES[agent]);
  if (loading) return <p role="status" className="mb-3 flex items-center gap-2 text-[12px] text-muted"><Spinner /> Asking the agents for their models…</p>;
  if (!silent.length && catalog?.some(({ models }) => models.length)) return null;
  return (
    <p role="status" className="mb-3 flex items-center gap-2 text-[12px] text-attention" data-testid="models-missing">
      {silent.length ? `${together(silent)} did not give ${silent.length > 1 ? "their" : "its"} models: what you chose stays.` : "No agent gave its models."}
      <Button size="sm" onClick={() => void loadModels(true)}>Ask again</Button>
    </p>
  );
}

function Favorites() {
  const { favorites } = useModels();
  return (
    <Row id="llm-favorites">
      <OpenPanel id="llm-favorites">{heldText(favorites.length || undefined, "favorite")}</OpenPanel>
    </Row>
  );
}

function SubWorkspaces() {
  const { catalog } = useModels();
  const child = useSettings().now.settings.child_models;
  const own = child?.enabled ? child : undefined;
  const says = own?.default ? modelName(catalog, own.default) : own?.rules.length ? plural(own.rules.length, "exception") : "Same as new chats";
  return (
    <Row id="child-model-switch">
      <OpenPanel id="child-model-switch">{says}</OpenPanel>
    </Row>
  );
}

const NO_RULES: ChildModelSettings = { enabled: false, rules: [] };

function FavoritesPanel() {
  return (
    <>
      <MissingModels />
      <LlmFavorites busy={useSettings().busy} />
    </>
  );
}

/** The rules are saved together, once they make sense. */
function SubWorkspacesPanel({ close }: { close: () => void }) {
  const { now, update, busy } = useSettings();
  const { catalog, chat: kept } = useModels();
  const chat = now.settings.chat_default ?? kept;
  const [draft, setDraft] = useState<ChildDraft>(now.settings.child_models ?? NO_RULES);
  const checked = validateChildren(draft, catalog);
  const inherit = chat ? `Same as new chats · ${modelName(catalog, chat)}` : "Same as new chats";
  return (
    <fieldset disabled={busy} className="min-w-0">
      <MissingModels />
      <ChildModelRules value={draft} catalog={catalog} inherit={inherit} chat={chat} change={(next) => {
        const first = !draft.default && !draft.rules.length;
        setDraft(first ? { ...next, enabled: true } : next);
      }} />
      {typeof checked === "string" && <p role="alert" className="mt-2 text-[12px] text-attention">{checked}</p>}
      <div className="mt-3 flex justify-end gap-2 border-t border-line pt-3">
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button variant="primary" data-testid="save-model" disabled={typeof checked === "string"}
          onClick={() => typeof checked !== "string" && void update({ child_models: checked }).then((saved) => saved && close())}>
          Save
        </Button>
      </div>
    </fieldset>
  );
}

function LocalModels() {
  const count = useAsked("ollama.status", () => client.call("ollama.status", {})).answer?.models.length;
  return (
    <Row id="local-models">
      <OpenPanel id="local-models">{heldText(count, "model", "Install")}</OpenPanel>
    </Row>
  );
}

function Suggestions() {
  const { now, update } = useSettings();
  return (
    <Row id="prompt-suggestions">
      <Switch id="prompt-suggestions" on={now.settings.prompt_suggestions} onChange={(prompt_suggestions) => void update({ prompt_suggestions })} />
    </Row>
  );
}

function AgentBrowser() {
  const { now, update } = useSettings();
  return (
    <Row id="agent-browser">
      <Switch id="agent-browser" on={now.settings.agent_browser} onChange={(agent_browser) => void update({ agent_browser })} />
    </Row>
  );
}

function DailyReview() {
  return (
    <Row id="daily-review">
      <Button onClick={() => openSettings(true, "daily-review")} aria-label="Open the daily review's settings" data-testid="daily-review">Open</Button>
    </Row>
  );
}

function IdleAgents() {
  const { now, update } = useSettings();
  return (
    <Row id="idle-minutes">
      <Choice id="idle-minutes" title={settingOf("idle-minutes").title} value={now.settings.workspaces.idle_session_minutes} choices={[5, 15, 30, 60, 120, 240, 0]}
        text={idleText} width={160} onChange={(idle_session_minutes) => void update({ workspaces: { idle_session_minutes } })} />
    </Row>
  );
}

function MemoryLimit() {
  const { now, update } = useSettings();
  return (
    <Row id="memory-guard-percent">
      <Choice id="memory-guard-percent" title={settingOf("memory-guard-percent").title} value={now.settings.workspaces.memory_guard_percent}
        choices={[40, 50, 60, 70, 80, 90, 0]} text={memoryText} width={190} onChange={(memory_guard_percent) => void update({ workspaces: { memory_guard_percent } })} />
    </Row>
  );
}

function CodexUpdates() {
  const { now, update, apart } = useSettings();
  return (
    <Row id="codex-auto-update" below={!apart && <CodexCliSettings />}>
      <Switch id="codex-auto-update" on={now.settings.codex_auto_update} onChange={(codex_auto_update) => void update({ codex_auto_update })} />
    </Row>
  );
}

function CliModel() {
  const { now, update } = useSettings();
  const { default_agent, default_model, default_effort, default_fast, chat_default } = now.settings;
  const agent = AGENTS.find((kind) => kind === default_agent) ?? "claude";
  const own = default_agent || default_model ? { agent, model: default_model ?? "", effort: default_effort, fast: default_fast ?? false } : undefined;
  return (
    <Row id="cli-model-switch">
      <ModelControl id="cli-model-switch" own={own} chatDefault={chat_default ?? null}
        onChange={(entry) => void update({ default_agent: entry.agent, default_model: entry.model, default_effort: entry.effort ?? "", default_fast: entry.fast })} />
    </Row>
  );
}

export const agentsRows = {
  "chat-default": () => <Row id="chat-default"><DefaultModel /></Row>,
  "llm-favorites": Favorites,
  "child-model-switch": SubWorkspaces,
  "local-models": LocalModels,
  "prompt-suggestions": Suggestions,
  "agent-browser": AgentBrowser,
  "daily-review": DailyReview,
  "idle-minutes": IdleAgents,
  "memory-guard-percent": MemoryLimit,
  "codex-auto-update": CodexUpdates,
  "cli-model-switch": CliModel,
};

export const agentsPanels = {
  "llm-favorites": FavoritesPanel,
  "child-model-switch": SubWorkspacesPanel,
  "local-models": LocalModelsSettings,
};
