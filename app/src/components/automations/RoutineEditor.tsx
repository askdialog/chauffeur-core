// An automation's settings, each saved as a new version of its file, then the file itself, folded:
// edited as text, or put back as one of its versions was.

import type { LoadoutEntry, RoutineInfo, RoutineModel, RoutineUpdateSettingsParams } from "@chauffeur/protocol";
import { Bell, Check, ChevronRight, Clock, Cpu, Pencil, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { modelsText, sameModel, sameModels } from "@/lib/automations";
import { fromEntry, type ModelChoice, modelKey, modelName } from "@/lib/models";
import { errorMessage } from "@/lib/rpc";
import { sameSchedule, scheduleText, whenText } from "@/lib/routines";
import { client, upsertRoutine } from "@/state/app";
import { Fallbacks } from "../Fallbacks";
import { ModelPicker } from "../ModelPicker";
import { Button, Spinner } from "../ui";
import { useModelNames } from "./common";
import { type HistoryLoad, ReadError } from "./routineHistory";
import { policyText, RoutineNotifications } from "./RoutineNotifications";
import { RoutineScheduleFields } from "./RoutineScheduleFields";

const sections = [
  { key: "model", label: "Model", Icon: Cpu },
  { key: "schedule", label: "Schedule", Icon: Clock },
  { key: "notifications", label: "Notifications", Icon: Bell },
] as const;
type Section = (typeof sections)[number]["key"];
type Candidate = { params: RoutineUpdateSettingsParams; result?: RoutineInfo; error?: string };

/** The most models an automation falls back on. */
const MOST_FALLBACKS = 3;
/** An automation's model in the terms of the settings' fields, and back: it has no Fast. */
const entryOf = ({ agent, model, effort }: RoutineModel): LoadoutEntry => ({ agent, model: model ?? "", effort, fast: false });
const modelOf = ({ agent, model, effort }: Pick<ModelChoice, "agent" | "model" | "effort">): RoutineModel => ({ agent, model: model || undefined, effort: effort ?? undefined });

export function RoutineEditor({
  routine,
  load,
  locked,
  saving,
  setSaving,
}: {
  routine: RoutineInfo;
  load: HistoryLoad;
  locked: boolean;
  saving: boolean;
  setSaving: (value: boolean) => void;
}) {
  const [section, setSection] = useState<Section | null>(null);
  const [params, setParams] = useState<RoutineUpdateSettingsParams | null>(null);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [raw, setRaw] = useState<{ file: string; base: string } | null>(null);
  const [error, setError] = useState("");
  const [savedVersion, setSavedVersion] = useState<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const policy = routine.spec.notifications ?? "every_run";
  const failures = routine.spec.notify_on_failure ?? false;
  const catalog = useModelNames();
  const choice = params?.run_model ?? routine.spec;
  const fallbacks = params?.fallbacks ?? routine.spec.fallbacks;
  const keys = [choice, ...fallbacks].map(({ agent, model }) => modelKey(catalog, agent, model));
  const twice = fallbacks.find((_, index) => keys.indexOf(keys[index + 1]!) <= index);
  const changed =
    params &&
    (!sameModel(choice, routine.spec) ||
      !sameModels(fallbacks, routine.spec.fallbacks) ||
      params.notifications !== policy ||
      params.notify_on_failure !== failures ||
      (params.schedule && !sameSchedule(params.schedule, routine.spec.schedule)));
  const stale = params != null && params.expected_version !== routine.version;
  const preview = params && candidate?.params === params ? candidate : null;

  useEffect(() => {
    if (!params || !changed || stale || twice) return;
    let valid = true;
    const timer = setTimeout(() => {
      client.call("routine.update_settings", { ...params, preview: true }).then(
        (result) => {
          if (valid) setCandidate({ params, result });
        },
        (reason) => {
          if (valid) setCandidate({ params, error: errorMessage(reason) });
        },
      );
    }, 150);
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [params, changed, stale, twice, attempt]);

  function edit(which: Section, button: HTMLButtonElement) {
    opener.current = button;
    setParams(
      params ?? {
        routine: routine.id,
        expected_version: routine.version,
        notifications: policy,
        notify_on_failure: failures,
      },
    );
    setSection(which);
    setSavedVersion(null);
    setError("");
  }
  function finish() {
    setSection(null);
    setParams(null);
    setCandidate(null);
    setError("");
    requestAnimationFrame(() => opener.current?.focus());
  }
  async function save() {
    const request = params
      ? () => client.call("routine.update_settings", params)
      : raw
        ? () => client.call("routine.edit", { routine: routine.id, file: raw.file })
        : null;
    if (!request) return;
    setSaving(true);
    setError("");
    try {
      const result = await request();
      upsertRoutine(result);
      setRaw(null);
      setSavedVersion(result.version);
      if (section) finish();
    } catch (reason) {
      setError(`Could not save version ${routine.version + 1}. ${errorMessage(reason)} Your changes are still here.`);
    } finally {
      setSaving(false);
    }
  }
  function change(next: RoutineUpdateSettingsParams) {
    setParams(next);
    setError("");
  }
  const dirty = section ? changed : raw != null;
  const previewInfo = changed ? preview?.result : routine;
  const now = new Date();
  const nextVersion = routine.version + 1;
  const saveButton = (
    <Button
      data-testid="routine-save"
      size="sm"
      variant={dirty ? "primary" : "secondary"}
      busy={saving}
      disabled={locked || !dirty || stale || (!!section && !previewInfo)}
      onClick={() => void save()}
    >
      {saving ? "Saving…" : `Save as version ${nextVersion}`}
    </Button>
  );
  const form = section && params && (
    <fieldset
      disabled={locked}
      className="flex min-w-0 flex-col gap-3 border-t border-line bg-raised p-3"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !locked) {
          e.preventDefault();
          finish();
        }
      }}
    >
      {section === "model" ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full max-w-[280px]">
              <ModelPicker
                field
                offersFast={false}
                disabled={locked}
                value={{ ...fromEntry(entryOf(choice)), model: choice.model ?? null }}
                onChange={(next) => change({ ...params, run_model: modelOf(next) })}
              />
            </div>
            <span className="text-muted">Applies to future runs.</span>
          </div>
          <div role="group" aria-label="If it is not available, use" className="w-full max-w-[280px]">
            If it is not available, use
            <Fallbacks
              primary={entryOf(choice)}
              entries={fallbacks.map(entryOf)}
              catalog={catalog}
              most={MOST_FALLBACKS}
              change={(entries) => change({ ...params, fallbacks: entries.map((entry) => modelOf(fromEntry(entry))) })}
              field={(entry, set) => (
                <ModelPicker
                  field
                  offersFast={false}
                  disabled={locked}
                  value={{ ...fromEntry(entry), model: entry.model || null }}
                  onChange={(next) => set(entryOf(modelOf(next)))}
                />
              )}
            />
          </div>
        </>
      ) : section === "schedule" ? (
        <>
          <RoutineScheduleFields
            schedule={params.schedule ?? routine.spec.schedule}
            change={(schedule) => change({ ...params, schedule })}
          />
          {routine.state === "active" && previewInfo?.next_run_at && (
            <p className="text-muted">
              Next run after saving <strong className="text-fg">{whenText(previewInfo.next_run_at, now)}</strong>
            </p>
          )}
        </>
      ) : (
        <RoutineNotifications
          policy={params.notifications}
          failures={params.notify_on_failure}
          change={(notifications, notify_on_failure) => change({ ...params, notifications, notify_on_failure })}
        />
      )}
      {stale ? (
        <p role="alert" className="text-attention">
          Version {routine.version} was saved while you were editing. Cancel and reopen these settings to edit the latest
          version.
        </p>
      ) : twice ? (
        <p role="alert" className="text-attention">
          {modelName(catalog, { agent: twice.agent, model: twice.model ?? null })} is there twice: choose another model for one of them.
        </p>
      ) : (
        changed &&
        !preview && (
          <p role="status" className="flex items-center gap-2">
            <Spinner /> Previewing changes…
          </p>
        )
      )}
      {!stale && preview?.error && (
        <p role="alert" className="text-danger">
          {preview.error}{" "}
          <Button
            size="xs"
            onClick={() => {
              setCandidate(null);
              setAttempt((n) => n + 1);
            }}
          >
            Retry preview
          </Button>
        </p>
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-muted">Saves a new version of its file.</span>
        <Button aria-label="Cancel settings changes" size="sm" onClick={finish}>
          Cancel
        </Button>
        {saveButton}
      </div>
    </fieldset>
  );

  return (
    <>
      <section
        aria-label="Settings"
        className="divide-y divide-line overflow-hidden rounded-md border border-line bg-panel text-[12px] text-fg"
      >
        {sections.map(({ key: which, label, Icon }) => (
          <div key={which}>
            <div className="flex min-h-[42px] items-center gap-2 px-3 py-1.5">
              <span className="flex w-[136px] shrink-0 items-center gap-2 font-medium">
                <Icon size={13} className="text-muted" />
                {label}
              </span>
              <Button
                size="sm"
                className="h-auto min-h-6 min-w-0 !whitespace-normal py-0.5 text-left tabular-nums aria-expanded:border-accent"
                aria-label={`Edit ${which}`}
                aria-expanded={section === which}
                disabled={locked || raw != null}
                title={raw ? "Save or discard your file changes to edit settings" : `Edit ${which}`}
                onClick={(e) => edit(which, e.currentTarget)}
              >
                {which === "model" && modelsText(catalog, routine.spec)}
                {which === "schedule" && scheduleText(routine.spec.schedule)}
                {which === "notifications" && policyText[policy] + (failures ? " · also on failure" : "")}{" "}
                <Pencil size={11} className="shrink-0" />
              </Button>
            </div>
            {section === which && form}
          </div>
        ))}
        {savedVersion === routine.version && (
          <p role="status" className="flex items-center gap-1 px-3 py-2 text-success">
            <Check size={12} /> Saved as version {savedVersion}.
          </p>
        )}
      </section>
      <details className="group/file mt-3 text-[12px]" data-testid="view-file">
        <summary className="flex h-7 w-fit list-none items-center gap-1.5 rounded-md text-[12.5px] font-medium text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
          <ChevronRight size={13} className="transition-transform group-open/file:rotate-90" /> View file
          {dirty && <span className="font-normal text-attention">Unsaved changes</span>}
        </summary>
        <div className="flex flex-col gap-2 pt-1.5">
          {!section && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="mr-auto text-muted">Version {routine.version}</span>
              {raw && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    setRaw(null);
                    setError("");
                    textarea.current?.focus();
                  }}
                >
                  Discard
                </Button>
              )}
              {saveButton}
            </div>
          )}
          {raw && raw.base !== routine.file && (
            <p className="text-attention">
              Version {routine.version} was saved while you were editing. Saving your file creates a version after it.
            </p>
          )}
          {!section && error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          <textarea
            ref={textarea}
            aria-label="The automation's file"
            spellCheck={false}
            readOnly={!!section || locked}
            value={raw?.file ?? previewInfo?.file ?? routine.file}
            onChange={(e) => {
              const file = e.target.value;
              setRaw(file === routine.file ? null : { file, base: raw?.base ?? routine.file });
              setSavedVersion(null);
              setError("");
            }}
            className="min-h-[260px] w-full resize-y rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-fg outline-none focus:border-line-strong"
          />
          <Versions
            routine={routine}
            load={load}
            locked={locked || !!section}
            restore={(file) => {
              setRaw(file === routine.file ? null : { file, base: routine.file });
              setSavedVersion(null);
              setError("");
              textarea.current?.focus();
            }}
          />
        </div>
      </details>
    </>
  );
}

/** Every version of the file, the newest first; one put in the editor becomes the current one once saved. */
function Versions({
  routine,
  load: { history, error, retry },
  restore,
  locked,
}: {
  routine: RoutineInfo;
  load: HistoryLoad;
  restore: (file: string) => void;
  locked: boolean;
}) {
  const failure = error || history?.versions_error;
  const now = new Date();
  return (
    <section aria-label="Versions" className="flex flex-col gap-1 text-muted">
      {failure ? (
        <ReadError label="the versions" error={failure} retry={retry} />
      ) : !history ? (
        <p role="status">
          <Spinner /> Loading the versions…
        </p>
      ) : (
        history.versions.map((version) => (
          <div key={version.version} className="flex items-center gap-2 px-1 py-0.5 text-[12.5px]">
            <span className="w-10 shrink-0 text-fg">v{version.version}</span>
            <span className="flex-1">{whenText(version.created_at, now)}</span>
            {version.version !== routine.version && (
              <Button
                variant="ghost"
                size="xs"
                disabled={locked}
                aria-label={`Load version ${version.version}`}
                onClick={() => restore(version.file)}
                title="Put this version in the editor; save to make it current"
              >
                <RotateCcw size={10} /> Load
              </Button>
            )}
          </div>
        ))
      )}
    </section>
  );
}
