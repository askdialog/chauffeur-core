// A run that stopped because its model was no longer available, and waits for the user to send it on
// with the next one (docs/adr/routine-fallback-models.md): on its automation's page and in its conversation.

import type { ChatInfo, RoutineInfo, RoutineStop } from "@chauffeur/protocol";
import { RotateCw } from "lucide-react";
import { useState } from "react";
import { waitingToGoOn } from "@/lib/automations";
import { modelName } from "@/lib/models";
import { useApp } from "@/state/app";
import { runAgain } from "@/state/automations";
import { Button } from "../ui";
import { useModelNames } from "./common";

export function RunAgainButton({ routine, chat, next }: { routine: RoutineInfo; chat: string; next: RoutineStop["next"] }) {
  const catalog = useModelNames();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      className="shrink-0"
      busy={busy}
      title="It goes on in the same conversation, from where it stopped"
      onClick={() => {
        setBusy(true);
        void runAgain(routine, chat).finally(() => setBusy(false));
      }}
    >
      {!busy && <RotateCw size={12} />} Run again with {modelName(catalog, { agent: next.agent, model: next.model ?? null })}
    </Button>
  );
}

/** Under a run's conversation, once it stopped: its last notice says why. */
export function StoppedRun({ chat }: { chat: ChatInfo }) {
  const routine = useApp((s) => Object.values(s.routines).find((one) => one.last_run?.chat_id === chat.id));
  const stopped = waitingToGoOn(routine?.last_run, chat);
  if (!routine || !stopped) return null;
  return (
    <div className="mx-auto flex w-full max-w-[860px] items-center gap-2 px-5 pb-2 text-[12px] text-muted">
      This run stopped before its end. <RunAgainButton routine={routine} chat={chat.id} next={stopped.next} />
    </div>
  );
}
