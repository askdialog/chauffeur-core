import type { ReviewCodeFix, ReviewSubject } from "@chauffeur/protocol";
import { Clock, Eye, PencilLine } from "lucide-react";
import { useState } from "react";
import { copyText } from "@/lib/copyText";
import { minutesText } from "@/lib/inbox";
import { openExternal } from "@/lib/native";
import { plural, shortDay } from "@/lib/reviews";
import { AGENTS, frequency, needsDraft, permissionLine, stepsText } from "@/lib/reviewSubjects";
import { errorMessage } from "@/lib/rpc";
import { selectWorkspace, toast } from "@/state/app";
import { useProposalAnswer } from "@/state/inbox";
import { decideReview, openMoment, prepareReview } from "@/state/reviews";
import { Part, ProposalCard } from "./Proposal";
import { Button } from "./ui";

const replies = {
  instruction: { question: "Add this instruction?", yes: "Yes, add it", hint: "The agents will read it in new chats." },
  permission: { question: "Grant this right?", yes: "Yes, allow it", hint: "The agent will no longer ask first." },
  code: { question: "Mark the draft ready for review?", yes: "Yes, mark it ready", hint: "You merge it yourself if you say yes, or Chauffeur closes the draft and archives the workspace if you say no." },
  external: { question: "Have you done this?", yes: "I did it", hint: "Chauffeur records your answer and changes nothing there." },
};

export function ReviewProposal({ subject: s, onLater }: { subject: ReviewSubject; onLater: (button: HTMLElement) => void }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <ProposalCard id={`subject:${s.id}`} title={s.title} {...replies[s.fix.kind]} disabled={needsDraft(s)}
      answer={(yes) => void decideReview(s, yes)} onLater={onLater}>
      <Part icon={Eye} label="What keeps coming back">
        <p>{s.summary}</p>
        <p className="mt-1 text-muted">{frequency(s)}</p>
        {!!s.evidence.length && (
          <button className="mt-2 text-accent hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Hide moments" : `Show ${plural(s.evidence.length, "moment")}`}
          </button>
        )}
        {expanded && s.evidence.map((e) => (
          <button key={e.id} className="mt-2 block w-full rounded-md border border-line p-2 text-left hover:bg-raised" onClick={() => openMoment(e.workspace_id, e.chat_id, e.source_seq)}>
            <span className="block text-muted">{shortDay(e.at)} · {e.workspace}</span>
            {e.quote && <span className="whitespace-pre-wrap">{e.human ? "You" : e.role} · {e.quote}</span>}
          </button>
        ))}
      </Part>
      <Part icon={Clock} label="What it costs you">
        {/* None last week: what one costs, rather than nothing. */}
        About {s.weight.value ? `${minutesText(s.weight.value)} a week` : `${minutesText(s.weight.minutes_each)} each time`}.
        <p className="mt-1 text-muted">{s.weight.cost_reason}</p>
      </Part>
      <Part icon={PencilLine} label="What would change"><Change subject={s} /></Part>
    </ProposalCard>
  );
}

function Change({ subject: s }: { subject: ReviewSubject }) {
  const { fix, code_fix: code } = s;
  const preparing = useProposalAnswer((state) => state[`subject:${s.id}`] !== undefined);
  switch (fix.kind) {
    case "instruction":
      return <><p className="whitespace-pre-wrap">{fix.line}</p><p className="mt-1 text-muted">In the personal instructions for {fix.agents.map((a) => AGENTS[a]).join(" and ")}.</p></>;
    case "permission":
      return <><code>{fix.rule}</code><p className="mt-1">{permissionLine(fix.rule, fix.agent)}</p></>;
    case "external":
      return <>
        <p>In {fix.system}</p>
        <ol className="my-2 list-decimal pl-5">{fix.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
        <Button size="sm" onClick={() => void copySteps(stepsText(fix.system, fix.steps))}>Copy</Button>
      </>;
    case "code":
      return <div className="space-y-2">
        <p>{fix.brief}</p>
        {code && <PullRequests code={code} />}
        {code?.state === "preparing" && <p>{AGENTS[code.agent]} is preparing the draft.</p>}
        {code?.reason && <p className="text-attention">{code.reason}</p>}
        {code?.state === "failed" && !code.reason && <p>The agent stopped without a draft.</p>}
        {(!code || code.state === "not_started") && <Button size="sm" busy={preparing} onClick={() => void prepareReview(s)}>Prepare it</Button>}
        {code?.workspace_id && <Button size="sm" onClick={() => code.chat_id ? openMoment(code.workspace_id!, code.chat_id) : selectWorkspace(code.workspace_id!)}>Open workspace</Button>}
      </div>;
  }
}

async function copySteps(text: string) {
  try {
    await copyText(text);
    toast("Steps copied");
  } catch (error) {
    toast(`Could not copy the steps: ${errorMessage(error)}`, "error");
  }
}

export function PullRequests({ code }: { code: ReviewCodeFix }) {
  return code.pull_requests.map((pr) => (
    <button key={pr.url} className="block text-left text-accent hover:underline"
      onClick={() => void openExternal(pr.url).catch((error) => toast(`Could not open the pull request: ${errorMessage(error)}`, "error"))}>
      {pr.repo} #{pr.number} · {pr.merged_at ? "Merged" : pr.closed_at ? "Closed" : pr.ready_at || !pr.draft ? "Ready for review" : "Draft"}
    </button>
  ));
}
