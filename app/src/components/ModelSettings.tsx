import type { AppSettings, LoadoutEntry, SettingsUpdate } from "@chauffeur/protocol";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ChildDraft, validateChildren } from "@/lib/childModelDraft";
import { AGENTS, AGENT_NAMES, effectiveLoadout, modelName } from "@/lib/models";
import { loadLoadout, loadModels, useApp } from "@/state/app";
import { ChildModelRules } from "./ChildModelRules";
import { LlmFavorites } from "./LlmFavorites";
import { EntryFields, ModelSummary } from "./ModelFields";
import { Button, Spinner } from "./ui";

type Props = {
  settings: AppSettings;
  update: (change: SettingsUpdate) => Promise<boolean>;
  busy: boolean;
  target: string | null;
};

const tasks = [
  { id: "chat-default", title: "New chats", hint: "The default for new chats and workspaces." },
  { id: "child-model-switch", title: "Sub-workspaces", hint: "Applies to all parents unless an exception matches. You can override this at creation." },
  { id: "cli-model-switch", title: "CLI", hint: "Used by chauffeur new without --model." },
  { id: "daily-review-model-override", title: "Daily review", hint: "Used for daily reviews and weekly synthesis." },
] as const;
type Task = typeof tasks[number]["id"];

export function ModelSettings(props: Props) {
  return <Models key={props.target} {...props} />;
}

function Models({ settings, update, busy, target }: Props) {
  const catalog = useApp((s) => s.models);
  const loading = useApp((s) => s.modelsLoading);
  const saved = useApp((s) => s.loadout);
  useEffect(() => {
    if (!catalog) void loadModels();
  }, [catalog]);
  useEffect(() => {
    if (!saved) void loadLoadout();
  }, [saved]);

  const [editing, setEditing] = useState<Task | undefined>(
    target === "child-effort" || target === "child-fast" ? "child-model-switch" : tasks.find((task) => task.id === target)?.id,
  );
  const panel = useRef<HTMLDivElement>(null);
  // Empty loadouts use catalog defaults. An unread loadout has no safe default to pin yet.
  const first = saved == null ? undefined : effectiveLoadout(saved, catalog)[0];
  const preferred = useApp((s) => s.chatDefault);
  const chat = settings.chat_default ?? preferred ?? first;
  const child = settings.child_models;
  const review = settings.daily_review;
  const entries: Record<Task, LoadoutEntry | undefined> = {
    "chat-default": chat,
    "child-model-switch": child?.enabled ? child.default : undefined,
    "cli-model-switch": settings.default_agent || settings.default_model ? {
      agent: AGENTS.find((agent) => agent === settings.default_agent) ?? "claude",
      model: settings.default_model ?? "", effort: settings.default_effort, fast: settings.default_fast ?? false,
    } : undefined,
    "daily-review-model-override": review.agent ? {
      agent: review.agent, model: review.model ?? "", effort: review.effort, fast: review.fast ?? false,
    } : undefined,
  };
  const exception = child?.enabled && child.rules.length === 1 ? child.rules[0] : undefined;
  const source = exception?.parent_model
    ? modelName(catalog, { agent: exception.parent_agent, model: exception.parent_model })
    : exception && AGENT_NAMES[exception.parent_agent];
  const hints: Record<Task, string> = {
    "chat-default": "Default",
    "child-model-switch": exception
      ? `${source} → ${modelName(catalog, { agent: exception.child_agent, model: exception.child_model })}`
      : child?.enabled && child.rules.length ? `${child.rules.length} exceptions`
      : child?.enabled && child.default ? "All parents" : "Same as new chats",
    "cli-model-switch": entries["cli-model-switch"] ? "chauffeur new" : "Same as new chats",
    "daily-review-model-override": !review.enabled ? "Off" : review.agent ? "Every day at 18:00" : "Same as new chats",
  };
  const offline = catalog?.filter((item) => item.error).map(({ agent }) => AGENT_NAMES[agent]);
  const task = tasks.find((item) => item.id === editing);
  return (
    <div ref={panel} className="text-[12.5px]">
      {loading ? <p className="mb-2 flex items-center gap-2 text-muted"><Spinner /> Loading models…</p> :
        (!catalog?.some(({ models }) => models.length) || !!offline?.length) && (
          <div className="mb-2 text-[12px] text-attention">
            {offline?.length ? `Unavailable: ${offline.join(", ")}. Saved choices are shown.` : "No models available."}
            <Button size="sm" variant="ghost" onClick={() => void loadModels(true)}>Retry</Button>
          </div>
        )}
      {task ? (
        <Editor task={task} settings={settings} target={target} busy={busy} update={update} initial={entries[task.id]} chat={chat}
          close={() => {
            setEditing(undefined);
            requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>(`[data-testid="${task.id}"]`)?.focus());
          }} />
      ) : (
        <>
          <h3 className="text-[13px] font-medium">Default models</h3>
          <p className="mb-2 mt-1 text-[12px] text-muted">Choose which model starts each task.</p>
          <div className="divide-y divide-line overflow-hidden rounded-lg border border-line">
            {tasks.map(({ id, title }) => {
              const entry = entries[id] ?? chat;
              const fallbacks = id === "child-model-switch" && child?.enabled ? child.fallbacks : undefined;
              return (
                <button key={id} data-testid={id} disabled={busy} onClick={() => setEditing(id)}
                  className="flex min-h-[34px] w-full items-center gap-2 px-3 py-1 text-left hover:bg-hover">
                  <span className="w-[35%] shrink-0">{title}<span title={hints[id]} className="block truncate text-[11.5px] text-muted">{hints[id]}</span></span>
                  <span className="min-w-0 flex-1">
                    {entry ? <ModelSummary entry={entry} catalog={catalog} /> : "Agent default"}
                    {!!fallbacks?.length && <span className="block truncate text-[11.5px] text-muted">
                      Fallback · {fallbacks.map((item) => modelName(catalog, item)).join(" → ")}
                    </span>}
                  </span>
                  <ChevronRight className="text-muted" size={13} />
                </button>
              );
            })}
          </div>
          <LlmFavorites target={target} busy={busy} />
        </>
      )}
    </div>
  );
}

function Editor({ task, initial, chat, settings, busy, update, close, target }: Props & {
  task: typeof tasks[number];
  initial?: LoadoutEntry;
  chat?: LoadoutEntry;
  close: () => void;
}) {
  const catalog = useApp((s) => s.models);
  const fields = useRef<HTMLDivElement>(null);
  useEffect(() => {
    fields.current?.querySelector("select")?.focus();
  }, []);
  const [draft, setDraft] = useState<LoadoutEntry | null>();
  const entry = draft === undefined ? initial : draft ?? undefined;
  const [children, setChildren] = useState<ChildDraft>(settings.child_models ?? { enabled: false, rules: [] });
  const checked = task.id === "child-model-switch" ? validateChildren(children, catalog) : undefined;
  const inherit = chat ? `Same as new chats · ${modelName(catalog, chat)}` : "Same as new chats";
  const save = async () => {
    let patch: SettingsUpdate;
    switch (task.id) {
      case "chat-default":
        if (!entry) return;
        patch = { chat_default: entry };
        break;
      case "child-model-switch":
        if (!checked || typeof checked === "string") return;
        patch = { child_models: checked };
        break;
      case "cli-model-switch":
        patch = entry ? { default_agent: entry.agent, default_model: entry.model, default_effort: entry.effort ?? "", default_fast: entry.fast }
          : { default_agent: "", default_model: "" };
        break;
      case "daily-review-model-override":
        patch = { daily_review: { ...settings.daily_review, agent: entry?.agent ?? null, model: entry?.model || null,
          effort: entry?.effort, fast: entry?.fast } };
        break;
    }
    if (await update(patch)) close();
  };
  return (
    <fieldset disabled={busy} className="min-w-0">
      <Button variant="ghost" size="sm" className="-ml-2 mb-1" onClick={close}><ChevronLeft size={13} /> Models</Button>
      <h3 className="text-[13px] font-medium">{task.title}</h3>
      <p className="mb-2 mt-1 text-[12px] text-muted">{task.hint}</p>
      <div ref={fields} data-testid={task.id}>
        {task.id === "child-model-switch" ? (
          <div data-testid={!children.default && (target === "child-effort" || target === "child-fast") ? target : undefined}>
            {!children.default && (target === "child-effort" || target === "child-fast") && (
              <p className="mb-2 text-[12px] text-muted">Choose a model below to override reasoning effort and Fast mode for sub-workspaces.</p>
            )}
            <ChildModelRules value={children} catalog={catalog} inherit={inherit} change={(next) => {
              const firstChoice = !children.default && !children.rules.length;
              setChildren(firstChoice ? { ...next, enabled: true } : next);
            }} />
            {typeof checked === "string" && <p role="alert" className="mt-2 text-[12px] text-attention">{checked}</p>}
          </div>
        ) : (
          <div className="rounded-lg border border-line px-3 py-2">
            <EntryFields label="Model" entry={entry} catalog={catalog} change={(value) => setDraft(value ?? null)}
              inherit={task.id === "chat-default" ? undefined : inherit} />
          </div>
        )}
      </div>
      <div className="mt-3 flex justify-end gap-2 border-t border-line pt-2">
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button variant="primary" data-testid="save-model" disabled={typeof checked === "string" || (task.id === "chat-default" && !entry)}
          onClick={() => void save()}>Save</Button>
      </div>
    </fieldset>
  );
}
