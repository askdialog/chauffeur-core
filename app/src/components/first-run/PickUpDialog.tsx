// Claude Code's past work, listed before anything moves, then brought in (docs/adr/claude-code-import.md).

import type { ClaudeCodeImportResult } from "@chauffeur/protocol";
import { ChevronRight, GitBranch, MessagesSquare } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { pickUp } from "@/lib/firstRun";
import { errorMessage } from "@/lib/rpc";
import { client } from "@/state/app";
import { bringPastWorkIn } from "@/state/firstRun";
import { Button, Modal, Spinner } from "../ui";
import { Disclosure } from "./Stuck";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function PickUpDialog({ onClose }: { onClose: () => void }) {
  const [plan, setPlan] = useState<ClaudeCodeImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    client.call("claudecode.import", { all: false, dry_run: true, move_changes: false }).then((read) => { if (live) setPlan(read); }, (e: unknown) => { if (live) setError(`Could not read your conversations: ${errorMessage(e)}`); });
    return () => { live = false; };
  }, []);
  const rows = plan && pickUp(plan);

  const bringIn = async () => {
    setBusy(true);
    await bringPastWorkIn();
    onClose();
  };

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!busy}
      title="Your work in Claude Code"
      width={620}
      footer={
        <>
          <span className="mr-auto min-w-0 text-[12px] text-muted">{error ? <span role="alert" className="text-danger selectable">{error}</span> : busy ? "This can take a few minutes." : "Claude Code keeps its own copy."}</span>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!rows || rows.open.length + rows.past.length === 0} onClick={() => void bringIn()} data-testid="bring-in">
            {rows ? `Bring in ${plural(rows.conversations, "conversation")}` : "Bring them in"}
          </Button>
        </>
      }
    >
      {!rows ? (
        !error && <p role="status" className="flex items-center gap-2 text-[12.5px] text-muted"><Spinner /> Reading your conversations…</p>
      ) : (
        <div className="space-y-4 text-[12.5px]" data-testid="pick-up-rows">
          {rows.open.length > 0 && (
            <Group title="Not finished" hint="Each comes with its branch and its changes.">
              {rows.open.map(({ key, title, detail }) => <Line key={key} icon={<GitBranch size={14} />} title={title} detail={detail} />)}
            </Group>
          )}
          {rows.past.length > 0 && (
            <Group title="Past conversations" hint="To read again and ask about, one place per repo.">
              {rows.past.map(({ repo, titles }) => (
                <li key={repo}>
                  <details>
                    <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3 py-2 hover:bg-hover [&::-webkit-details-marker]:hidden">
                      <span className="shrink-0 text-muted"><MessagesSquare size={14} /></span>
                      <span className="min-w-0 flex-1 truncate text-fg">{repo}</span>
                      <span className="shrink-0 text-muted">{plural(titles.length, "conversation")}</span>
                      <ChevronRight size={13} className="shrink-0 text-muted transition-transform [details[open]>summary>&]:rotate-90" />
                    </summary>
                    <ul className="space-y-1 pr-3 pb-2.5 pl-9 text-muted">{titles.map((title, index) => <li key={index} className="truncate" title={title}>{title}</li>)}</ul>
                  </details>
                </li>
              ))}
            </Group>
          )}
          <div>
            {rows.left.length > 0 && (
              <Disclosure label={`${plural(rows.left.length, "conversation")} left where ${rows.left.length === 1 ? "it is" : "they are"}`}>
                <ul className="space-y-1.5 pb-1.5 pl-5 text-muted">
                  {rows.left.map(({ key, title, reason }) => <li key={key} className="break-words"><span className="text-fg">{title}</span>: {reason}</li>)}
                </ul>
              </Disclosure>
            )}
            {rows.warnings.length > 0 && (
              <Disclosure label={`${plural(rows.warnings.length, "thing")} to know`}>
                <ul className="space-y-1.5 pl-5 text-muted">{rows.warnings.map((warning) => <li key={warning} className="break-words selectable">{warning}</li>)}</ul>
              </Disclosure>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function Group({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="font-semibold text-fg">{title}</h3>
      <p className="mb-1.5 text-muted">{hint}</p>
      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-raised">{children}</ul>
    </section>
  );
}

function Line({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <li className="flex items-center gap-2.5 px-3 py-2">
      <span className="shrink-0 text-muted">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-fg" title={title}>{title}</span>
      <span className="max-w-[60%] shrink-0 truncate text-muted" title={detail}>{detail}</span>
    </li>
  );
}
