import type { AgentKind } from "@chauffeur/protocol";
import { useState } from "react";
import { agentState, agentToUse, FIRST_NAMES } from "@/lib/firstRun";
import { AGENTS } from "@/lib/models";
import { isMac } from "@/lib/keys";
import { errorMessage } from "@/lib/rpc";
import { useApp } from "@/state/app";
import { chooseAgent, setFirstRun } from "@/state/firstRun";
import { AgentRows } from "./AgentRows";
import { LocalModel } from "./LocalModel";
import { Disclosure } from "./Stuck";
import { StepFoot, StepPage } from "./StepPage";

/** 1. The agent that works for the user: what is already on their computer, one is enough. */
export function AgentStep() {
  const usage = useApp((s) => s.usage);
  const [picked, setPicked] = useState<AgentKind | null>(null);
  const [local, setLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const used = agentToUse(usage, picked);
  const checking = AGENTS.some((agent) => agentState(usage?.find((one) => one.agent === agent), false).kind === "checking");

  const go = async (agent: AgentKind, model?: string) => {
    setBusy(true);
    setError(null);
    try {
      await chooseAgent(agent, model);
      await setFirstRun({ step: "code" });
    } catch (e) {
      setError(`Could not go on with ${FIRST_NAMES[agent]}: ${errorMessage(e)}`);
      setBusy(false);
    }
  };

  return (
    <StepPage title="Which agent works for you?" intro="It uses the plan you already have. No key to paste." width={600}>
      <AgentRows used={used} onUse={setPicked} />
      <Disclosure label={`Without an account: a model on ${isMac ? "this Mac" : "this computer"}`} className="mt-2.5" onOpen={setLocal}>
        {local && <LocalModel onUse={(model) => void go("codex", model)} />}
      </Disclosure>
      <StepFoot
        note="One is enough. You can add the others whenever you want."
        error={error}
        action={used ? `Continue with ${FIRST_NAMES[used]}` : checking ? "Looking for your agents…" : "Sign in to an agent first"}
        disabled={!used}
        busy={busy}
        onAction={() => used && void go(used)}
      />
    </StepPage>
  );
}
