// 3. What to start with: a question, a change, or past work picked up. The example is ready to send;
// what follows is the conversation itself, not a page that says it is ready.

import { FilePenLine, Folder, History, type LucideIcon, MessageCircleQuestion } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { fieldPress } from "@/lib/fieldPress";
import { example, FIRST_NAMES, lastWorkedFirst, type Start } from "@/lib/firstRun";
import { hasMod } from "@/lib/keys";
import { errorMessage } from "@/lib/rpc";
import { useApp } from "@/state/app";
import { firstChoice, lookAround, setFirstRun, startFirst, useDraft, useFirstRun } from "@/state/firstRun";
import { useRepoCatalog } from "@/state/repos";
import { AgentIcon } from "../AgentIcon";
import { Button, cx, proseFieldProps, Select } from "../ui";
import { PickUpDialog } from "./PickUpDialog";
import { StepPage } from "./StepPage";

type Card = { start: Start; icon: LucideIcon; title: string; detail: string };

export function StartStep() {
  const catalog = useRepoCatalog().repos;
  const agent = useApp((s) => firstChoice(s).agent);
  const found = useFirstRun((s) => s.found);
  // The one last worked in first.
  const repos = lastWorkedFirst((catalog ?? []).filter((repo) => repo.is_default), found?.folders ?? []);
  useEffect(() => {
    if (!useFirstRun.getState().found) void lookAround();
  }, []);
  // What the user wrote for each start; the example until then, which follows the repo.
  const { written, ...draft } = useDraft();
  const change = useDraft.setState;
  const repo = repos.find(({ key }) => key === draft.repo) ?? repos[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listing, setListing] = useState(false);
  const go = useRef<HTMLButtonElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const ready = !!repo;
  useEffect(() => {
    if (ready && document.activeElement === document.body) go.current?.focus();
  }, [ready]);

  const conversations = found?.conversations ?? 0;
  const start = draft.start === "pick_up" && conversations === 0 ? "ask" : draft.start;
  const cards: Card[] = [
    { start: "ask", icon: MessageCircleQuestion, title: "Ask a question", detail: "Read-only, nothing changes." },
    { start: "change", icon: FilePenLine, title: "Ask for a change", detail: "On a copy. You review it first." },
    ...(conversations > 0 ? [{ start: "pick_up", icon: History, title: "Pick up past work", detail: `${conversations} conversation${conversations === 1 ? "" : "s"} found here.` } satisfies Card] : []),
  ];
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = cards[(cards.findIndex((card) => card.start === start) + step + cards.length) % cards.length]!;
    change({ start: next.start });
    event.currentTarget.querySelector<HTMLElement>(`[data-start="${next.start}"]`)?.focus();
  };

  if (!catalog) return null;
  if (!repo) {
    return (
      <StepPage title="What do we start with?" intro="Choose your code first." width={760}>
        <Button variant="primary" onClick={() => void setFirstRun({ step: "code" })}>Choose my code</Button>
      </StepPage>
    );
  }
  const text = start === "pick_up" ? "" : (written[start] ?? example(start, repo.name));
  const send = async () => {
    if (start === "pick_up" || busy || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await startFirst(start, repo.key, text.trim());
    } catch (e) {
      setError(`Could not start: ${errorMessage(e)}`);
      setBusy(false);
    }
  };

  return (
    <StepPage title="What do we start with?" intro="Choose a start. The example is ready, you can change it." width={760}>
      <div role="radiogroup" aria-label="Start" className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cards.length}, minmax(0, 1fr))` }} onKeyDown={onKeyDown}>
        {cards.map(({ start: value, icon: Icon, title, detail }) => {
          const on = value === start;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => change({ start: value })}
              data-start={value}
              className={cx("flex flex-col items-start rounded-[10px] border px-4 py-3.5 text-left", on ? "border-accent bg-accent/10" : "border-line bg-panel hover:border-line-strong")}
            >
              <span className={cx("mb-2 flex size-7 items-center justify-center rounded-lg", on ? "bg-accent/20 text-accent" : "border border-line bg-raised text-muted")}><Icon size={16} /></span>
              <span className="block text-[14px] font-semibold text-fg">{title}</span>
              <span className="block text-[12.5px] text-muted">{detail}</span>
            </button>
          );
        })}
      </div>
      {start === "pick_up" ? (
        <div className="mt-3.5 rounded-[10px] border border-line-strong bg-panel px-4 py-3.5" data-testid="pick-up">
          <div className="flex items-center gap-3">
            <span className="flex size-[34px] shrink-0 items-center justify-center rounded-lg border border-line bg-raised"><AgentIcon agent="claude" size={18} /></span>
            <div>
              <div className="text-[13.5px] font-semibold text-fg">Claude Code</div>
              <p className="text-[12.5px] text-muted">{conversations} conversation{conversations === 1 ? "" : "s"} in the last two months</p>
            </div>
          </div>
          <div className="mt-3 flex items-center gap-4 border-t border-line pt-3">
            <p className="min-w-0 flex-1 text-[12.5px] text-muted">Nothing moves before you have seen the list. A branch you bring here is freed in its original folder, without losing a file.</p>
            <Button variant="primary" className="h-8 px-3.5 text-[13px]" onClick={() => setListing(true)} data-testid="pick-up-list">See the list</Button>
          </div>
        </div>
      ) : (
        <div
          className="mt-3.5 cursor-text rounded-[10px] border border-line-strong bg-panel px-4 py-3.5 focus-within:border-accent/60"
          onMouseDown={fieldPress(() => message.current?.focus())}
          data-keep-clear
        >
          <textarea
            {...proseFieldProps}
            ref={message}
            aria-label={start === "ask" ? "Your question" : "The change you want"}
            rows={3}
            value={text}
            onChange={(event) => change({ written: { ...written, [start]: event.target.value } })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !hasMod(event)) return;
              event.preventDefault();
              void send();
            }}
            className="block w-full resize-none bg-transparent text-[14px] leading-normal text-fg focus:outline-none"
            data-testid="first-message"
          />
          <div className="mt-2 flex items-center gap-2">
            <Select
              value={repo.key}
              options={repos.map(({ key, name }) => ({ value: key, label: name, icon: <Folder size={13} /> }))}
              onChange={(key) => change({ repo: key })}
              title="Repo"
              className="h-7 border border-line-strong bg-raised px-2"
            />
            <span className="flex items-center gap-1.5 text-[12.5px] text-muted"><AgentIcon agent={agent} size={14} /> {FIRST_NAMES[agent]}</span>
            <span className="min-w-0 flex-1 text-right text-[12.5px]">{error && <span role="alert" className="text-danger selectable">{error}</span>}</span>
            <Button ref={go} variant="primary" className="h-8 px-3.5 text-[13px]" busy={busy} disabled={!text.trim()} onClick={() => void send()} data-testid="first-run-go">
              {start === "ask" ? "Ask" : "Start"}
            </Button>
          </div>
        </div>
      )}
      {listing && <PickUpDialog onClose={() => setListing(false)} />}
    </StepPage>
  );
}
