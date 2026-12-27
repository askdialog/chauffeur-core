// The sidebar's card for a cloud worker left on: no workspace uses it, the daemon could not stop it
// (gcloud signed out, say), and it is billed until then. It goes once the worker is stopped.

import type { WorkerInfo } from "@chauffeur/protocol";
import { Cloud } from "lucide-react";
import { hourly, workerCopy } from "@/lib/workers";
import { openSettings, useApp } from "@/state/app";
import { FootCard, useClosable } from "./FootCard";
import { Button } from "./ui";

export function WorkerStillOnCard() {
  return useApp((s) => s.workersStillOn).map((worker) => <StillOn key={worker.name} worker={worker} />);
}

function StillOn({ worker }: { worker: WorkerInfo }) {
  const [closed, close] = useClosable(`worker:${worker.name}`);
  const french = navigator.language.startsWith("fr");
  const copy = workerCopy(french);
  if (closed) return null;
  return (
    <FootCard id={`worker-still-on-${worker.name}`} icon={Cloud} tone="attention" title={copy.stillOnTitle(worker.name)} onClose={close} closeTitle={copy.close}>
      <div className="mt-1 space-y-1">
        <p className="break-words text-muted">{copy.stillOn(worker.name, hourly(worker.hourly_usd, french))}</p>
        <p className="break-words text-muted selectable">{worker.stop_error}</p>
        <p className="text-faint">{copy.stillOnRetry}</p>
        <Button size="sm" onClick={() => openSettings(true, "transfer")}>
          {copy.openSettings}
        </Button>
      </div>
    </FootCard>
  );
}
