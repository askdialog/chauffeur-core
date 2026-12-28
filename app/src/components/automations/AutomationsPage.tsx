// The Automations page (docs/adr/automations-page.md): what Chauffeur does by itself, in one list
// with the weekly review, how to make one more, and which ones could not run. One picked shows in
// its place (`AutomationDetail`).

import { Repeat, Sparkles, WandSparkles } from "lucide-react";
import { useState } from "react";
import { couldNotRun } from "@/lib/automations";
import { awaitedLogins } from "@/lib/awaitedLogins";
import { isMac } from "@/lib/keys";
import { suggestionsText } from "@/lib/routines";
import { openAutomation, showFindRoutines, showNewRoutine, useApp } from "@/state/app";
import { useAutomations, useReadLastRuns } from "@/state/automations";
import { Badge, Button, EmptyState, Spinner } from "../ui";
import { AutomationDetail } from "./AutomationDetail";
import { AutomationRow, AutomationsHead, WeeklyReviewRow } from "./AutomationRow";
import { CouldNotRun, LineField } from "./common";
import { LoginExpired } from "./LoginExpired";

export function AutomationsPage() {
  // One deleted while it shows leaves the list.
  const picked = useApp((s) => (s.automation ? s.routines[s.automation] : undefined));
  return picked ? <AutomationDetail key={picked.id} routine={picked} /> : <AutomationList />;
}

function AutomationList() {
  const loaded = useApp((s) => s.workspacesLoaded);
  const routines = useAutomations();
  useReadLastRuns(routines);
  return (
    <section className="flex min-h-0 flex-1 flex-col" data-testid="automations-page">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4" data-tauri-drag-region>
        <Repeat size={14} className="shrink-0 text-muted" />
        <h1 className="text-[13px] font-medium" data-tauri-drag-region>
          Automations
        </h1>
        <span className="min-w-0 truncate text-[12.5px] text-muted">What Chauffeur does by itself on this {isMac ? "Mac" : "computer"}</span>
      </header>
      {loaded ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="@container mx-auto w-full max-w-[1112px] p-4">
            {routines.length === 0 && (
              <p className="mb-3 text-[13px] text-muted">
                No automation of yours yet: describe what you do every day or every week, try it by hand, then switch it on.
              </p>
            )}
            <Describe />
            <FindInWork />
            {couldNotRun(routines).map((routine) => (
              <CouldNotRun key={routine.id} routine={routine} action={<Button onClick={() => openAutomation(routine.id)}>Open</Button>} />
            ))}
            {awaitedLogins(routines).map((awaited) => (
              <LoginExpired {...awaited} key={awaited.key} />
            ))}
            <div role="table" aria-label="Automations" className="overflow-hidden rounded-lg border border-line bg-panel">
              <AutomationsHead />
              <WeeklyReviewRow />
              {routines.map((routine) => (
                <AutomationRow key={routine.id} routine={routine} />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <EmptyState title="Loading…" />
      )}
    </section>
  );
}

/** Starts an automation from what it should do; the dialog asks for the rest. */
function Describe() {
  const [text, setText] = useState("");
  return (
    <LineField
      icon={<Sparkles size={15} />}
      label="Describe an automation"
      placeholder="Describe what should be done, and when…"
      value={text}
      onChange={setText}
      onSubmit={() => showNewRoutine(true, text.trim())}
      testId="describe-automation"
    >
      <Button type="submit" variant="primary" data-testid="create-automation">
        Create
      </Button>
    </LineField>
  );
}

/** Find routines (docs/adr/find-routines.md), and how many of its suggestions wait. */
function FindInWork() {
  const find = useApp((s) => s.routineFind);
  const kept = suggestionsText(find);
  return (
    <button
      type="button"
      onClick={() => showFindRoutines(true)}
      className="group mt-1.5 mb-3 flex h-6 items-center gap-1.5 text-[12.5px] font-medium text-accent"
      data-testid="find-automations"
    >
      {find?.running ? <Spinner size={13} /> : <WandSparkles size={13} />}
      <span className="group-hover:underline">Find some in my recent work</span>
      {kept && <Badge tone={find?.suggestions.some((one) => one.state === "new") ? "accent" : "neutral"}>{kept}</Badge>}
    </button>
  );
}
