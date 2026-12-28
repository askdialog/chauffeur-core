import { ListChecks } from "lucide-react";
import { useContext } from "react";
import { setFirstRun, useFirstRun } from "@/state/firstRun";
import { OnRail } from "../FootCard";
import { RailIcon } from "../rail/RailButton";
import { STEPS } from "./FirstRun";

/** The way back to a first launch put off, at the foot of the sidebar and on its rail, until it is over. */
export function FinishSetup() {
  const state = useFirstRun((s) => s.state);
  const onRail = useContext(OnRail) !== null;
  if (state?.phase !== "later") return null;
  const step = STEPS.findIndex((one) => one.step === state.step) + 1;
  const where = `Step ${step} of ${STEPS.length}`;
  const resume = () => void setFirstRun({ later: false });
  if (onRail) return <RailIcon name="Finish setting up" says={{ text: where }} onClick={resume} data-testid="rail-finish-setup"><ListChecks size={17} /></RailIcon>;
  return (
    <button type="button" onClick={resume} className="mx-2 mb-2 flex w-[calc(100%-16px)] shrink-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-muted hover:bg-hover hover:text-fg" data-testid="finish-setup">
      <ListChecks size={14} /> <span className="flex-1">Finish setting up</span> <span className="text-faint">{step} of {STEPS.length}</span>
    </button>
  );
}
