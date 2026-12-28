// The agents, each with what stands between it and the user: the first step of the first launch, and
// what "New workspace" says of an agent that cannot work yet.

import type { AgentKind } from "@chauffeur/protocol";
import { Check, Unplug } from "lucide-react";
import { type ReactNode, useState } from "react";
import { agentState, FIRST_NAMES } from "@/lib/firstRun";
import { isMac } from "@/lib/keys";
import { AGENTS } from "@/lib/models";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { loadUsage, signIn, toast, useApp } from "@/state/app";
import { AgentIcon } from "../AgentIcon";
import { Button, Spinner } from "../ui";
import { Stuck } from "./Stuck";

/** Claude Code comes with Chauffeur. */
const INSTALL: Partial<Record<AgentKind, string>> = {
  codex: "https://developers.openai.com/codex/cli",
  vibe: "https://github.com/mistralai/mistral-vibe",
};

const HERE = isMac ? "this Mac" : "this computer";

/** `used` is the agent to go on with: another one that is ready offers to take its place. */
export function AgentRows({ agents = AGENTS, used, onUse }: { agents?: AgentKind[]; used: AgentKind | null; onUse: (agent: AgentKind) => void }) {
  return (
    <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-panel" data-testid="agent-rows">
      {agents.map((agent) => <AgentRow key={agent} agent={agent} used={used} onUse={onUse} />)}
    </ul>
  );
}

function AgentRow({ agent, used, onUse }: { agent: AgentKind; used: AgentKind | null; onUse: (agent: AgentKind) => void }) {
  const usage = useApp((s) => s.usage?.find((one) => one.agent === agent));
  const state = agentState(usage, useApp((s) => s.signingIn.includes(agent)));
  // "Use another agent" puts the card away: the line stays, for whoever changes their mind.
  const [aside, setAside] = useState(false);
  const name = FIRST_NAMES[agent];
  const install = INSTALL[agent];
  const start = () => void signIn(agent);

  if (state.kind === "expired" && !aside) {
    return (
      <li className="p-2" data-agent={agent}>
        <Stuck
          icon={Unplug}
          title={`${name} asks you to sign in again`}
          detail={state.detail}
          testId="agent-expired"
          actions={
            <>
              <Button variant="primary" onClick={start}>Sign in again</Button>
              <Button onClick={() => setAside(true)}>Use another agent</Button>
            </>
          }
        >
          Your sign-in expired. Your plan and your conversations do not change.
        </Stuck>
      </li>
    );
  }

  const row = (detail: ReactNode, action: ReactNode) => (
    <li className="flex min-h-16 items-center gap-3 px-4 py-2.5" data-agent={agent} data-state={state.kind}>
      <span className="flex size-[34px] shrink-0 items-center justify-center rounded-lg border border-line bg-raised"><AgentIcon agent={agent} size={18} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold text-fg">{name}</div>
        <p className="text-[12.5px] text-muted">{detail}</p>
      </div>
      {action}
    </li>
  );
  const signInButton = <Button onClick={start} aria-label={`Sign in to ${name}`}>Sign in</Button>;
  switch (state.kind) {
    case "checking":
      return row(`Looking for it on ${HERE}…`, <Spinner className="text-muted" />);
    case "ready":
      return row(
        `Signed in on ${HERE}${state.plan ? `, ${state.plan} plan` : ""}`,
        used === agent
          ? <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-success"><Check size={14} /> Ready</span>
          : <Button onClick={() => onUse(agent)} aria-label={`Use ${name} instead`}>Use this one</Button>,
      );
    case "signing_in":
      return row("Finish in your browser: this goes on by itself.", <Button onClick={start} aria-label={`Open the sign-in page of ${name} again`}>Open it again</Button>);
    case "not_installed":
      return row(`Not installed on ${HERE}`, install && <Button onClick={() => void openExternal(install)} aria-label={`How to install ${name}`}>How to install it</Button>);
    case "unread":
      return row(
        <span title={state.detail}>Chauffeur could not tell whether you are signed in.</span>,
        <Button onClick={() => void loadUsage(true).catch((error) => toast(`Could not read it: ${errorMessage(error)}`, "error"))}>Try again</Button>,
      );
    case "signed_out":
      return row("Installed, not signed in yet", signInButton);
    case "expired":
      return row("Your sign-in expired", signInButton);
  }
}
