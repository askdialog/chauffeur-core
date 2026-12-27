// What an automation keeps in mind from one run to the next: the open steps of its workspace's
// board (docs/adr/workspace-board.md), which its agents write and read. The board itself is edited
// in the workspace's Tasks view; here a step can only be let go.

import type { BoardStep, WorkspaceInfo } from "@chauffeur/protocol";
import { X } from "lucide-react";
import { useState } from "react";
import { boardLock, openSteps, plannedText, refusalText, tickOp } from "@/lib/board";
import { whenText } from "@/lib/routines";
import { errorMessage } from "@/lib/rpc";
import { toast } from "@/state/app";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { IconButton } from "../ui";

export function ToFollow({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const load = useWorkspaceSelector(session, (s) => s.board);
  const relay = useWorkspaceSelector(session, (s) => s.relay);
  const [leaving, setLeaving] = useState<string | null>(null);
  const steps = load.status === "ready" ? openSteps(load.board) : [];
  if (steps.length === 0) return null;
  const lock = boardLock(workspace.state, !!workspace.moved_to && relay?.connected === false);
  const letGo = async (step: BoardStep) => {
    setLeaving(step.id);
    try {
      await session.updateBoard([tickOp(step)]);
    } catch (error) {
      toast(refusalText("Could not mark it done", errorMessage(error)), "error");
    } finally {
      setLeaving(null);
    }
  };
  const now = new Date();
  return (
    <section className="mt-5" data-testid="to-follow">
      <h2 className="mb-2 font-semibold text-fg">To follow from one run to the next</h2>
      <ul className="overflow-hidden rounded-lg border border-line bg-panel">
        {steps.map((step) => (
          <li key={step.id} className="flex items-center gap-3 border-b border-line py-2 pr-2 pl-3.5 last:border-b-0" data-step={step.id}>
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-fg wrap-anywhere selectable">{step.text}</p>
              <p className="text-[12px] text-muted">
                {[`Since ${whenText(step.created_at, now)}`, step.status === "blocked" && "Blocked", step.planned_on && `Planned ${plannedText(step.planned_on, now)}`]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <IconButton title={lock ?? `Done, stop following: ${step.text}`} disabled={!!lock || leaving !== null} onClick={() => void letGo(step)}>
              <X size={14} />
            </IconButton>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-[12px] text-muted">Noted by the automation, which reads it before each run.</p>
    </section>
  );
}
