import type { RequestResponse, RunCommandAnswer } from "@chauffeur/protocol";
import { Play } from "lucide-react";
import { type KeyboardEvent, useContext, useId, useState } from "react";
import { type PermissionItem, permissionTitle, type RunCommandProposal, runCommandOutcome } from "@/lib/chat";
import { isMac } from "@/lib/keys";
import { AGENT_SHORT_NAMES } from "@/lib/models";
import { useRunCommandDraft } from "@/state/runCommandDraft";
import { Button, cx } from "../ui";
import { ChatIdContext, RequestFrame, type Respond, WorkspaceIdContext } from "./ChatItems";
import { ChatHostContext } from "./chatHost";

/**
 * The agent proposes the command that runs a repo (docs/adr/run-button-replaces-processes.md): the exact
 * command, which the user may change, whom it is kept for, and Save and run or Not now. Nothing ran yet.
 */
export function RunCommandCard({ item, proposal, readOnly, respond }: { item: PermissionItem; proposal: RunCommandProposal; readOnly: boolean; respond: Respond }) {
  const { repo, name } = proposal;
  const host = useContext(ChatHostContext);
  const workspace = useContext(WorkspaceIdContext) ?? "";
  const chat = host.chats[useContext(ChatIdContext) ?? ""];
  const id = useId();
  const open = item.state === "open" && !readOnly;
  const draft = useRunCommandDraft((s) => s[item.requestId]);
  const { command, keep }: RunCommandAnswer = (open ? draft : item.runCommand) ?? { command: proposal.command, keep: "me" };
  const change = (part: Partial<RunCommandAnswer>) => useRunCommandDraft.setState({ [item.requestId]: { command, keep, ...part } });
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"run" | "deny" | null>(null);
  const replaced = host.runCommands(workspace).find((one) => one.repo === repo && one.name === name);
  const answer = async (key: "run" | "deny", response: RequestResponse) => {
    setBusy(key);
    try {
      await respond(item.requestId, response);
    } finally {
      setBusy(null);
    }
  };
  const save = () => {
    if (command.trim() && !busy) void answer("run", { type: "allow", always: false, run_command: { command: command.trim(), keep } });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      change({ command: proposal.command });
      setEditing(false);
    } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) save();
    else return;
    // Escape would interrupt the agent.
    event.preventDefault();
  };
  const question = item.agent ? permissionTitle(item) : `Run ${repo} with this command?`;
  return (
    <RequestFrame
      icon={<Play size={11} fill="currentColor" />}
      title={open ? <span className="text-[12px] font-semibold text-attention">{chat ? AGENT_SHORT_NAMES[chat.agent] : "The agent"} proposes a run command</span> : question}
      state={item.state}
      outcome={runCommandOutcome(item)}
      outcomeTone={item.outcome === "allowed" ? "success" : "neutral"}
    >
      <div data-testid="run-command-card">
        {open && (
          <h3 id={`${id}-question`} className="mb-2 text-[13.5px] font-semibold text-fg">
            {question}
          </h3>
        )}
        {name && (
          <p className="mb-1.5 text-[12px] text-muted">
            Named <span className="font-mono text-fg">{name}</span>
            {open && replaced && replaced.command !== command && (
              <>
                , in place of <span className="font-mono selectable">{replaced.command}</span>
              </>
            )}
          </p>
        )}
        {editing && open ? (
          <textarea
            autoFocus
            aria-labelledby={`${id}-question`}
            rows={command.split("\n").length}
            value={command}
            onChange={(event) => change({ command: event.target.value })}
            onKeyDown={onKeyDown}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="block w-full resize-none rounded-md border border-accent/60 bg-[var(--terminal-bg)] px-3 py-2 font-mono text-[12px] text-fg focus:outline-none"
            data-testid="run-command-edit"
          />
        ) : (
          <pre className="rounded-md border border-line bg-[var(--terminal-bg)] px-3 py-2 font-mono text-[12px] wrap-anywhere whitespace-pre-wrap text-fg selectable" data-testid="run-command">
            {command}
          </pre>
        )}
        {open && (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
              <span id={`${id}-keep`}>Keep it for</span>
              <span role="group" aria-labelledby={`${id}-keep`} className="inline-flex rounded-md border border-line bg-bg p-px">
                {(["me", "team"] as const).map((one) => (
                  <button
                    key={one}
                    type="button"
                    aria-pressed={keep === one}
                    aria-describedby={`${id}-where`}
                    onClick={() => change({ keep: one })}
                    className={cx("h-5.5 rounded-[5px] px-2 text-[12px]", keep === one ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg")}
                  >
                    {one === "me" ? "Me" : "The team"}
                  </button>
                ))}
              </span>
              <span id={`${id}-where`}>
                {keep === "me"
                  ? `On ${host.movedTo(workspace) ?? (isMac ? "this Mac" : "this computer")}, for every workspace with ${repo}.`
                  : "In .chauffeur/settings.toml on this branch, so in your next PR."}
              </span>
            </div>
            <div className="mt-3 flex gap-1.5">
              <Button variant="primary" size="sm" busy={busy === "run"} disabled={busy !== null || !command.trim()} onClick={save}>
                Save and run
              </Button>
              {!editing && (
                <Button size="sm" disabled={busy !== null} onClick={() => setEditing(true)}>
                  Edit
                </Button>
              )}
              <Button size="sm" busy={busy === "deny"} disabled={busy !== null} onClick={() => void answer("deny", { type: "deny", message: null })}>
                Not now
              </Button>
            </div>
          </>
        )}
      </div>
    </RequestFrame>
  );
}
