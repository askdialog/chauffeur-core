import { useEffect, useState } from "react";
import { CircleCheck, Search, X } from "lucide-react";
import { guideSteps, offerExclusion, SPOTLIGHT_COST, SPOTLIGHT_OPTIONAL, SPOTLIGHT_WHY } from "@/lib/spotlight";
import {
  closeSpotlightGuide,
  closeSpotlightSuggestion,
  excludeFromSpotlight,
  markSpotlightOffered,
  useSpotlight,
  useSpotlightGuide,
  useSpotlightStatus,
} from "@/state/spotlight";
import { Button, Modal, Spinner } from "./ui";

/** Why Chauffeur recommends it and what it changes: in every place that offers it. */
function Why({ className = "" }: { className?: string }) {
  return (
    <p className={`text-[12px] leading-relaxed text-muted ${className}`} data-testid="spotlight-why">
      {SPOTLIGHT_WHY} {SPOTLIGHT_COST}
    </p>
  );
}

/** The guide beside System Settings and Finder: what to drag where, Done once Spotlight lets the
 *  folder go. Asks the state every few seconds only while open. */
export function SpotlightGuide() {
  const open = useSpotlight((s) => s.guide);
  const { status, done } = useSpotlightGuide();
  const steps = guideSteps(status?.folder ?? "chauffeur");
  return (
    <Modal
      open={open}
      onClose={closeSpotlightGuide}
      title="Exclude Chauffeur's folder from Spotlight"
      width={460}
      footer={
        done ? null : (
          <>
            <span className="mr-auto text-[11.5px] text-faint">{SPOTLIGHT_OPTIONAL}</span>
            <Button variant="ghost" onClick={() => void excludeFromSpotlight()} data-testid="spotlight-reopen">
              Open again
            </Button>
            <Button onClick={closeSpotlightGuide} data-testid="spotlight-guide-skip">
              Not now
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3" data-testid="spotlight-guide">
        <Why />
        <ol className="space-y-2">
          {steps.map((step, index) => (
            <li key={step} className="flex gap-2.5 text-[12.5px] leading-5 text-fg">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-line-strong text-[11px] text-muted">
                {index + 1}
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
        <div role="status" className="flex items-center gap-2 rounded-md border border-line bg-raised px-3 py-2 text-[12px]">
          {done ? (
            <>
              <CircleCheck size={14} className="text-success" />
              <span className="text-fg">Done: Spotlight no longer indexes your workspaces.</span>
            </>
          ) : (
            <>
              <Spinner />
              <span className="text-muted">Waiting for the folder to appear in Search Privacy…</span>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** The welcome screen's optional step, for a new user, only while Spotlight indexes the folder.
 *  Shown once: it counts as the one-time offer. */
export function SpotlightOnboarding() {
  const status = useSpotlightStatus();
  const [shown, setShown] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const offer = offerExclusion(status);
  useEffect(() => {
    if (offer && !shown) {
      setShown(true);
      markSpotlightOffered();
    }
  }, [offer, shown]);
  if (!shown || skipped) return null;
  const excluded = status?.state === "excluded";
  return (
    <div className="w-full max-w-[460px] space-y-2 rounded-lg border border-line bg-raised p-4 text-left" data-testid="spotlight-onboarding">
      <div className="flex items-center gap-1.5 font-medium text-fg">
        {excluded ? <CircleCheck size={14} className="text-success" /> : <Search size={14} />}
        {excluded ? "Chauffeur's folder excluded from Spotlight" : "Keep Spotlight off your workspaces"}
        <span className="ml-auto text-[11px] font-normal text-faint">Optional</span>
      </div>
      {!excluded && (
        <>
          <Why />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button size="sm" variant="primary" onClick={() => void excludeFromSpotlight()} data-testid="spotlight-onboarding-exclude">
              Exclude from Spotlight…
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSkipped(true)} data-testid="spotlight-onboarding-skip">
              Skip
            </Button>
          </div>
          <p className="text-[11.5px] text-faint">Skipping is fine: you can do it later in Settings › This Mac.</p>
        </>
      )}
    </div>
  );
}

/** After a workspace's creation, once, for whoever is past the onboarding. */
export function SpotlightSuggestion() {
  const open = useSpotlight((s) => s.suggestion);
  if (!open) return null;
  return (
    <div role="status" className="pointer-events-auto rounded-md border border-line-strong bg-raised px-3 py-2.5 text-[12.5px] text-fg shadow-xl" data-testid="spotlight-suggestion">
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <Search size={13} /> Exclude Chauffeur's folder from Spotlight?
        <button onClick={closeSpotlightSuggestion} className="ml-auto flex h-5 w-5 items-center justify-center text-faint hover:text-fg" aria-label="Dismiss">
          <X size={12} />
        </button>
      </div>
      <Why className="text-[11.5px]" />
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" variant="primary" onClick={() => void excludeFromSpotlight()} data-testid="spotlight-suggestion-exclude">
          Exclude…
        </Button>
        <Button size="sm" variant="ghost" onClick={closeSpotlightSuggestion} data-testid="spotlight-suggestion-skip">
          Not now
        </Button>
        <span className="text-[11px] text-faint">Fine to skip; it stays in Settings › This Mac.</span>
      </div>
    </div>
  );
}
