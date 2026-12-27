import type { RoutineSpec } from "@chauffeur/protocol";
import { useId } from "react";
import { Badge } from "../ui";

type Policy = NonNullable<RoutineSpec["notifications"]>;
export const policyText: Record<Policy, string> = {
  every_run: "Every run",
  chat_open: "Only if the chat is still open",
};

export function RoutineNotifications({
  policy,
  failures,
  change,
}: {
  policy: Policy;
  failures: boolean;
  change: (policy: Policy, failures: boolean) => void;
}) {
  const group = useId();
  return (
    <div className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 font-medium">Notify me when a run ends</legend>
        {(["every_run", "chat_open"] as const).map((value) => (
          <label key={value} className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              value={value}
              autoFocus={policy === value}
              checked={policy === value}
              onChange={() => change(value, failures)}
            />
            {policyText[value]} {value === "every_run" && <span className="text-muted">(default)</span>}
          </label>
        ))}
      </fieldset>
      <label className="flex items-start gap-2">
        <input className="mt-1" type="checkbox" checked={failures} onChange={(e) => change(policy, e.target.checked)} />
        <span>
          Also notify me when a run fails<span className="block text-muted">Alerts on failure even if the chat closes.</span>
        </span>
      </label>
      <section aria-label="Notification examples" aria-live="polite" className="border-t border-line pt-2">
        <h3 className="mb-1 font-semibold">Notification examples</h3>
        <Example
          time="09:00"
          title="Nothing to report"
          detail="Chat closed at the end of the run"
          notified={policy === "every_run"}
        />
        <Example
          time="09:10"
          title="A pull request needs your review"
          detail="Chat stayed open at the end of the run"
          notified
        />
      </section>
    </div>
  );
}

function Example({ time, title, detail, notified }: { time: string; title: string; detail: string; notified: boolean }) {
  return (
    <div className="flex items-center gap-3 py-1">
      <span className="font-mono text-faint">{time}</span>
      <div className="flex-1">
        {title}
        <div className="text-muted">{detail}</div>
      </div>
      <Badge tone={notified ? "success" : "neutral"}>{notified ? "Notified" : "No notification"}</Badge>
    </div>
  );
}
