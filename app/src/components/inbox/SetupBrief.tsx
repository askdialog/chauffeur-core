// A setup that fails (docs/adr/run-button-replaces-processes.md): the command, how it ended, its last words,
// and what to do about it.

import { RotateCw, ScrollText, WandSparkles } from "lucide-react";
import { useState } from "react";
import { relativeTime, workspaceName } from "@/lib/format";
import type { SetupItem } from "@/lib/inbox";
import { setupEnding } from "@/lib/runCommands";
import { toast } from "@/state/app";
import { markItemSeen, openItem } from "@/state/inbox";
import { askToFixSetup, retrySetup } from "@/state/run";
import { Button } from "../ui";
import { WorkspaceLog } from "../WorkspaceLog";

export function SetupBrief({ item }: { item: SetupItem }) {
  const { setup, last, workspaces } = item;
  const [asking, setAsking] = useState(false);
  const [log, setLog] = useState(false);
  const ask = async () => {
    setAsking(true);
    const asked = await askToFixSetup(last, setup);
    setAsking(false);
    if (asked) toast(`Asked in ${workspaceName(last)}: the answer will come here`, "info", { label: "Open", run: () => openItem(item) });
  };
  return (
    <div data-testid="setup-brief">
      <p className="text-[12px] text-muted">{[workspaceName(last), setup.repo, relativeTime(item.at)].join(" · ")}</p>
      <p className="mt-2.5 text-[13.5px] leading-relaxed text-fg selectable">
        <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-[12px] wrap-anywhere">{setup.command}</code> {setupEnding(setup)}. Tests and run commands may not work until it
        passes.
      </p>
      {workspaces > 1 && <p className="mt-1.5 text-[12.5px] text-muted">It failed in {workspaces} workspaces: this is the last one.</p>}
      {setup.tail.length > 0 && (
        <>
          <p className="mt-3 mb-1.5 text-[12px] text-muted">{setup.tail.length > 1 ? `Last ${setup.tail.length} lines` : "Last line"}</p>
          <pre className="rounded-md border border-line bg-[var(--terminal-bg)] px-2.5 py-2 font-mono text-[11px] leading-[18px] wrap-anywhere whitespace-pre-wrap text-[#d4d4d8] selectable">{setup.tail.join("\n")}</pre>
        </>
      )}
      <div className="mt-3.5 flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" busy={asking} disabled={setup.retrying} onClick={() => void ask()}>
          {!asking && <WandSparkles size={12} />} Ask the agent to fix it
        </Button>
        <Button size="sm" busy={setup.retrying} disabled={asking} onClick={() => void retrySetup(last.id, setup)}>
          {setup.retrying ? "Running again…" : <><RotateCw size={12} /> Try again</>}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setLog(true)}>
          <ScrollText size={12} /> Open the log
        </Button>
      </div>
      <p className="mt-3.5 text-[12px] text-muted">
        This leaves the Inbox as soon as the setup passes, or once you{" "}
        <button type="button" onClick={() => markItemSeen(item)} className="rounded text-muted underline underline-offset-2 hover:text-fg">
          mark it as seen
        </button>
        .
      </p>
      {log && <WorkspaceLog workspace={last} unfold={setup.process_id} onClose={() => setLog(false)} />}
    </div>
  );
}
