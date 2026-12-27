// The Routine view of a routine's workspace (docs/adr/routines.md): its state and schedule, Run
// now, Activate or Pause, its file (edited here or by its refining chat, each save a version), its
// runs and its versions. The daemon owns the schedule; this view only asks.

import type { RoutineInfo, RoutineRun, WorkspaceInfo } from "@chauffeur/protocol";
import { Pause, Play, Power, Sparkles } from "lucide-react";
import { useState } from "react";
import { errorMessage } from "@/lib/rpc";
import { stateText } from "@/lib/routines";
import { client, reopenChat, selectChat, setTab, toast, upsertRoutine, useApp } from "@/state/app";
import { Badge, Button } from "./ui";
import { Proposal } from "./Proposal";
import { RoutineEditor } from "./RoutineEditor";

export function RoutinePanel({ workspace, routine }: { workspace: WorkspaceInfo; routine: RoutineInfo }) {
  const [busy, setBusy] = useState<"run" | "state" | "save" | null>(null);
  const act = async (what: "run" | "state", call: () => Promise<void>, failed: string) => {
    setBusy(what);
    try {
      await call();
    } catch (error) {
      toast(`${failed}: ${errorMessage(error)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const runNow = () =>
    act(
      "run",
      async () => {
        const run = await client.call("routine.run", { routine: routine.id });
        selectChat(workspace.id, run.chat_id);
        setTab(workspace.id, "chat");
      },
      `Could not run ${routine.spec.name}`,
    );
  const setActive = (active: boolean) =>
    act(
      "state",
      async () => upsertRoutine(await client.call("routine.set_active", { routine: routine.id, active })),
      `Could not ${active ? "activate" : "pause"} ${routine.spec.name}`,
    );
  const openRun = (run: RoutineRun) => {
    if (run.status === null) return;
    if (run.closed) void reopenChat(run.chat_id);
    else selectChat(workspace.id, run.chat_id);
    setTab(workspace.id, "chat");
  };
  const openRefine = () => {
    if (!routine.refine_chat) return;
    const chat = useApp.getState().chats[routine.refine_chat];
    if (chat?.closed) void reopenChat(chat.id);
    else selectChat(workspace.id, routine.refine_chat);
    setTab(workspace.id, "chat");
  };

  const now = new Date();
  const active = routine.state === "active";
  const ready = workspace.state === "ready";
  return (
    <div className="h-full overflow-y-auto" data-testid="routine-panel">
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-6 py-5">
        <header className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[15px] font-semibold text-fg">{routine.spec.name}</h2>
              <Badge tone={active ? "success" : routine.state === "paused" ? "attention" : "neutral"}>
                {stateText(routine, now)}
              </Badge>
            </div>
            <p className="mt-1 text-[12px] text-muted">
              Permissions · {routine.spec.permission_mode.replace("_", " ")}
            </p>
            {routine.error && (
              <p className="mt-1 text-[12px] text-danger">The last scheduled run could not start: {routine.error}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {routine.refine_chat && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy != null}
                onClick={openRefine}
                title="The chat whose agent edits this routine's file"
              >
                <Sparkles size={12} /> Refine
              </Button>
            )}
            <Button size="sm" busy={busy === "run"} disabled={!ready || busy != null} onClick={() => void runNow()}>
              <Play size={12} /> Run now
            </Button>
            {active ? (
              <Button size="sm" busy={busy === "state"} disabled={busy != null} onClick={() => void setActive(false)}>
                <Pause size={12} /> Pause
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                busy={busy === "state"}
                disabled={busy != null}
                onClick={() => void setActive(true)}
                title="Run it on its schedule; a run missed while the Mac sleeps is caught up once"
              >
                <Power size={12} /> Activate
              </Button>
            )}
          </div>
        </header>

        {routine.proposal && <Proposal key={routine.proposal.id} routine={routine} proposal={routine.proposal} />}

        <RoutineEditor
          key={routine.id}
          routine={routine}
          locked={busy != null}
          saving={busy === "save"}
          setSaving={(saving) => setBusy(saving ? "save" : null)}
          openRun={openRun}
        />
      </div>
    </div>
  );
}
