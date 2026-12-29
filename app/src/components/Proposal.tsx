// A change an automation's run proposes, before any pull request (docs/adr/automations-propose.md):
// what it found, how it knows, and the user's answer. In the Inbox and in the automation's view.

import type { ReactNode } from "react";
import type { RoutineInfo, RoutineProposal } from "@chauffeur/protocol";
import { CircleHelp, Eye, type LucideIcon, PencilLine, TriangleAlert } from "lucide-react";
import { decideProposal, useProposalAnswer, useProposalNote } from "@/state/inbox";
import { Markdown } from "./Markdown";
import { Button, proseFieldProps } from "./ui";

/** `onLater` asks when it comes back, under the button pressed, where that means something. */
export function Proposal({ routine, proposal, onLater }: { routine: RoutineInfo; proposal: RoutineProposal; onLater?: (button: HTMLElement) => void }) {
  const { what } = proposal;
  return (
    <ProposalCard
      id={proposal.id} title={what.title} question={what.question} yes={what.yes} no={what.no}
      answer={(accept) => void decideProposal({ routine, proposal }, accept)} onLater={onLater}
      hint={`No pull request is opened before your answer. With a yes, it comes here, in your name. ${routine.spec.name} does not run again until then.`}
    >
      <Part icon={Eye} label="How it knows" text={what.evidence} />
      <Part icon={TriangleAlert} label="Why it matters" text={what.impact} />
      <Part icon={PencilLine} label="What it would change" text={what.change} />
      {what.unverified && <Part icon={CircleHelp} label="Not checked" text={what.unverified} />}
    </ProposalCard>
  );
}

type CardProps = {
  id: string;
  title: string;
  question: string;
  yes?: string | null;
  no?: string | null;
  disabled?: string | null;
  answer: (accept: boolean) => void;
  onLater?: (button: HTMLElement) => void;
  hint: string;
  children: ReactNode;
};

export function ProposalCard({ id, title, question, yes, no, disabled, answer, onLater, hint, children }: CardProps) {
  const note = useProposalNote((s) => s[id] ?? "");
  const answering = useProposalAnswer((s) => s[id]);
  const sending = answering !== undefined;
  return (
    <article className="@container wrap-anywhere" data-testid="proposal">
      <h3 className="text-[15px] leading-snug font-semibold text-fg selectable">{title}</h3>
      <dl className="mt-4 grid gap-x-6 gap-y-4 @min-[480px]:grid-cols-2 [&>div:last-child:nth-child(odd)]:col-span-full">
        {children}
      </dl>
      <section className="mt-5 rounded-lg border border-accent/50 bg-accent/5 p-4" aria-label="Your answer" data-keep-clear>
        <h4 className="text-[13.5px] font-medium text-fg">{question}</h4>
        <input
          {...proseFieldProps}
          value={note}
          readOnly={sending}
          onChange={(event) => useProposalNote.setState({ [id]: event.target.value })}
          placeholder="Add a word, if it helps: it goes with your answer"
          aria-label="A word with your answer"
          className="mt-3 h-8 w-full rounded-md border border-line bg-bg px-2.5 text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-accent"
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" busy={answering === true} disabled={sending || !!disabled} onClick={() => answer(true)}>
            {yes ?? "Yes, do it"}
          </Button>
          <Button size="sm" busy={answering === false} disabled={sending} onClick={() => answer(false)}>
            {no ?? "No"}
          </Button>
          {onLater && (
            <Button size="sm" variant="ghost" disabled={sending} aria-haspopup="menu" onClick={(event) => onLater(event.currentTarget)}>
              Later
            </Button>
          )}
        </div>
        <p className="mt-3 text-[12px] text-muted">
          {disabled && <span className="block text-attention">{disabled}</span>}
          {hint}
        </p>
      </section>
    </article>
  );
}

export function Part({ icon: Icon, label, text, children }: { icon: LucideIcon; label: string; text?: string; children?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
        <Icon size={13} className="shrink-0" /> {label}
      </dt>
      <dd className="mt-1 text-[12.5px] text-fg selectable">
        {text && <Markdown text={text} />}
        {children}
      </dd>
    </div>
  );
}
