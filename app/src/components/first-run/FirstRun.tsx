// The first launch, over the whole window: an agent, code, what to start with. Each step shows what
// the computer already has, can wait ("Later") and is taken up where it was left
// (docs/adr/first-launch-in-three-steps.md).

import type { FirstRunStep } from "@chauffeur/protocol";
import { Check } from "lucide-react";
import { Fragment } from "react";
import { setFirstRun, useFirstRun } from "@/state/firstRun";
import { useFollowUsage } from "@/state/usage";
import { Button, cx } from "../ui";
import { AgentStep } from "./AgentStep";
import { CodeStep } from "./CodeStep";
import { StartStep } from "./StartStep";

export const STEPS: { step: FirstRunStep; name: string }[] = [
  { step: "agent", name: "Your agent" },
  { step: "code", name: "Your code" },
  { step: "start", name: "What to start with" },
];

export function FirstRun() {
  const step = useFirstRun((s) => s.state?.step ?? "agent");
  // The sidebar, which reads the agents' logins, is not there.
  useFollowUsage();
  const reached = STEPS.findIndex((one) => one.step === step);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="first-run">
      <header className="grid h-11 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-line bg-sidebar px-4" data-tauri-drag-region>
        <span className="font-semibold tracking-tight text-fg" data-tauri-drag-region>Chauffeur</span>
        <ol className="flex items-center gap-2.5" aria-label="Steps">
          {STEPS.map(({ step: one, name }, index) => {
            const done = index < reached;
            const mark = (
              <span
                className={cx(
                  "flex size-5 items-center justify-center rounded-full border text-[11px] font-semibold",
                  done ? "border-success/40 bg-success/15 text-success" : index === reached ? "border-accent-strong bg-accent-strong text-white" : "border-line-strong",
                )}
              >
                {done ? <Check size={12} /> : index + 1}
              </span>
            );
            return (
              <Fragment key={one}>
                {index > 0 && <li aria-hidden className="h-px w-5 bg-line-strong" />}
                <li aria-current={index === reached ? "step" : undefined} className={cx("text-[12.5px]", index === reached ? "font-medium text-fg" : "text-muted")}>
                  {done
                    ? <button type="button" onClick={() => void setFirstRun({ step: one })} className="flex items-center gap-2 rounded hover:text-fg" title={`Back to “${name}”`}>{mark} {name}</button>
                    : <span className="flex items-center gap-2">{mark} {name}</span>}
                </li>
              </Fragment>
            );
          })}
        </ol>
        <Button variant="ghost" className="justify-self-end" onClick={() => void setFirstRun({ later: true })} data-testid="first-run-later">Later</Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {step === "agent" ? <AgentStep /> : step === "code" ? <CodeStep /> : <StartStep />}
      </div>
    </div>
  );
}
