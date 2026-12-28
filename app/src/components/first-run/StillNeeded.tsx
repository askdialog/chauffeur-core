// What a new workspace still lacks, atop its form, in the first launch's own terms: an agent that can
// work, and GitHub.

import type { AgentKind } from "@chauffeur/protocol";
import { agentState, agentToUse } from "@/lib/firstRun";
import { AGENTS, isLocalModel, type ModelChoice } from "@/lib/models";
import { useApp } from "@/state/app";
import { useGithubStatus } from "@/state/github";
import { useForge } from "@/state/gitlab";
import { ForgeSetup } from "../ForgeSetup";
import { AgentRows } from "./AgentRows";
import { GithubCard } from "./GithubCard";

/** `localReposSelected`: the repos chosen are all here, so GitHub can wait. */
export function StillNeeded({ choice, onAgent, localReposSelected }: { choice: ModelChoice; onAgent: (agent: AgentKind) => void; localReposSelected: boolean }) {
  const { agent } = choice;
  const usage = useApp((s) => s.usage);
  const { kind } = agentState(usage?.find((one) => one.agent === agent), useApp((s) => s.signingIn.includes(agent)));
  // Another agent that can work is offered under it.
  const other = agentToUse(usage, null);
  const cannotWork = !isLocalModel(choice.model) && kind !== "ready" && kind !== "checking" && kind !== "unread";
  const { status } = useGithubStatus();
  const unconnected = useForge() === "github" && !!status && (!status.git || !status.account);
  return (
    <>
      {cannotWork && <AgentRows agents={AGENTS.filter((one) => one === agent || one === other)} used={agent} onUse={onAgent} />}
      {unconnected && !(localReposSelected && status.git) ? <GithubCard status={status} line /> : <ForgeSetup compact localReposSelected={localReposSelected} />}
    </>
  );
}
