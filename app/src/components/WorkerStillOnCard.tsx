// The sidebar's card for a cloud worker left on: no workspace uses it, the daemon could not stop it
// (gcloud signed out, say), and it is billed until then. It goes once the worker is stopped.

import { Cloud, X } from "lucide-react";
import { useState } from "react";
import { hourly, workerCopy } from "@/lib/workers";
import { openSettings, useApp } from "@/state/app";
import { Button, IconButton } from "./ui";

export function WorkerStillOnCard() {
  const workers = useApp((s) => s.workersStillOn);
  const [closed, setClosed] = useState<string[]>([]);
  const french = navigator.language.startsWith("fr");
  const copy = workerCopy(french);
  return workers
    .filter((worker) => !closed.includes(worker.name))
    .map((worker) => (
      <div
        key={worker.name}
        className="mx-2 mb-2 shrink-0 rounded-lg border border-line bg-raised p-2.5 text-[12px] shadow-sm"
        data-testid={`worker-still-on-${worker.name}`}
      >
        <div className="flex items-start gap-2">
          <Cloud size={14} className="mt-px shrink-0 text-attention" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-medium text-fg">{copy.stillOnTitle}</div>
            <p className="break-words text-muted">{copy.stillOn(worker.name, hourly(worker.hourly_usd, french))}</p>
            <p className="break-words text-muted selectable">{worker.stop_error}</p>
            <p className="text-faint">{copy.stillOnRetry}</p>
            <Button size="sm" onClick={() => openSettings(true, "transfer")}>
              {copy.openSettings}
            </Button>
          </div>
          <IconButton title={copy.close} onClick={() => setClosed((names) => [...names, worker.name])}>
            <X size={12} />
          </IconButton>
        </div>
      </div>
    ));
}
