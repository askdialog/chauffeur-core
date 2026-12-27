// A small card at the foot of the sidebar when a newer Chauffeur is published. One click updates
// and restarts: Update now, or When idle, downloads and installs it through the
// daemon (agents or not), then reopens the app on it, at once or as soon as no agent works, and the
// new app replaces the daemon. The cross hides that version until a newer one comes. Restarting
// interrupts the agents' turns: when some work at the click, Update now says so first and
// offers to restart anyway or when idle. A version installed without a planned restart (from the
// CLI, or a plan cancelled) keeps Restart and Restart when idle. In a browser the app cannot reopen
// itself: Update only installs, and the user reopens Chauffeur. The update and the plan are followed
// in `state/update.ts`, whether the card shows or not.

import { ArrowUpCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { isTauri } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { DISMISSED_KEY, plannedRestart, type RestartPlan, restartWarning, updateCard, waitingForIdle } from "@/lib/update";
import { client, toast } from "@/state/app";
import { useUpdate } from "@/state/update";
import { FootCard } from "./FootCard";
import { Button, Spinner } from "./ui";

const set = useUpdate.setState;

export function UpdateCard() {
  const { status, dismissed, plan, power } = useUpdate();
  /** Why restarting now would hurt: agents work. */
  const [warning, setWarning] = useState<string | null>(null);
  const card = updateCard(status, dismissed);
  if (!card) return null;

  const install = async () => {
    try {
      set({ status: await client.call("update.install", {}) });
    } catch (error) {
      set({ plan: null });
      toast(`Could not update Chauffeur: ${errorMessage(error)}`, "error");
    }
  };
  /** Plans the restart, and installs the update first when it is not yet. */
  const go = (next: RestartPlan) => {
    setWarning(null);
    set({ plan: next });
    if (card.kind === "available" || card.kind === "failed") void install();
  };
  /** Updates and restarts at once unless agents work, which the card then says before asking again. */
  const askNow = async () => {
    const power = await client.call("power.get", {}).catch(() => null);
    const warning = power && restartWarning(power);
    if (warning) setWarning(warning);
    else go("now");
  };
  const dismiss = () => {
    localStorage.setItem(DISMISSED_KEY, card.version);
    set({ dismissed: card.version });
    setWarning(null);
  };

  const offered = card.kind === "available" || card.kind === "failed";
  const waiting = card.kind === "installed" && plan === "idle";

  return (
    <FootCard
      id="update-card"
      icon={ArrowUpCircle}
      tone="accent"
      title={card.kind === "installed" ? `Chauffeur ${card.version} is installed` : `Chauffeur ${card.version} is available`}
      onClose={offered ? dismiss : undefined}
      closeTitle="Hide until the next version"
      actions={
        isTauri ? (
          <Actions
            card={card.kind}
            plan={plan}
            warning={warning !== null}
            onNow={askNow}
            onAnyway={() => go("now")}
            onIdle={() => go("idle")}
            onCancel={() => set({ plan: null, power: null })}
          />
        ) : (
          offered && (
            <div className="mt-2 flex justify-end">
              <Button size="sm" variant="primary" onClick={install} data-testid="update-install">
                {card.kind === "failed" ? "Try again" : "Update"}
              </Button>
            </div>
          )
        )
      }
    >
      {card.kind === "installing" && (
        <div className="mt-0.5 flex items-start gap-1.5 text-muted" data-testid="update-step">
          <Spinner size={11} className="mt-[3px] shrink-0" />
          <span>
            {card.step}
            {plan && ` ${plannedRestart(plan)}`}
          </span>
        </div>
      )}
      {card.kind === "installed" && !isTauri && <div className="mt-0.5 text-muted">Quit and reopen Chauffeur to run it.</div>}
      {card.kind === "failed" && (
        <div className="mt-0.5 break-words text-danger" data-testid="update-error">
          {card.error}
        </div>
      )}
      {waiting && (
        <div className="mt-0.5 flex items-start gap-1.5 text-muted" data-testid="update-waiting">
          <Spinner size={11} className="mt-[3px] shrink-0" />
          <span>{waitingForIdle(power)}</span>
        </div>
      )}
      {warning && (
        <div className="mt-0.5 text-attention" data-testid="update-warning">
          {warning}
        </div>
      )}
    </FootCard>
  );
}

/** The card's buttons in the desktop app, where it can reopen itself. */
function Actions(props: {
  card: "available" | "installing" | "installed" | "failed";
  plan: RestartPlan | null;
  warning: boolean;
  onNow: () => void;
  onAnyway: () => void;
  onIdle: () => void;
  onCancel: () => void;
}) {
  const { card, plan, warning } = props;
  const row = (children: ReactNode) => <div className="mt-2 flex flex-wrap justify-end gap-1.5">{children}</div>;
  if (warning) {
    return row(
      <>
        <Button size="sm" variant="ghost" onClick={props.onAnyway} data-testid="update-anyway">
          Restart anyway
        </Button>
        <Button size="sm" variant="primary" onClick={props.onIdle} data-testid="update-when-idle">
          When idle
        </Button>
      </>,
    );
  }
  if (plan && (card === "installing" || card === "installed")) {
    return row(
      <>
        <Button size="sm" variant="ghost" onClick={props.onCancel} data-testid="update-cancel">
          Cancel
        </Button>
        {card === "installed" && (
          <Button size="sm" variant="primary" onClick={props.onAnyway} data-testid="update-now">
            Restart now
          </Button>
        )}
      </>,
    );
  }
  if (card === "installing") return null;
  // Short labels while the update is offered, so that both buttons hold on one line in the sidebar.
  const installed = card === "installed";
  return row(
    <>
      <Button size="sm" variant="ghost" onClick={props.onIdle} data-testid="update-when-idle">
        {installed ? "Restart when idle" : "When idle"}
      </Button>
      <Button size="sm" variant="primary" onClick={props.onNow} data-testid="update-restart">
        {installed ? "Restart" : "Update now"}
      </Button>
    </>,
  );
}
