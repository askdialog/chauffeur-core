// The microphone beside what is written to an agent (docs/adr/dictation-where-one-writes.md): what one
// says comes where the caret is, written by this computer. Its bubble offers the download it needs
// first, follows it, and says what went wrong. Nothing in a browser, which the shell does not record for.

import { Mic, X } from "lucide-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { dictationRow, type Notice, noticeText, spokenFor } from "@/lib/dictation";
import { isTauri, openMicrophoneSettings } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import type { SetupRow } from "@/lib/searchSetup";
import { labelOf } from "@/lib/shortcuts";
import { withinReach } from "@/lib/withinReach";
import { cancelDictating, dictate, downloadDictation, type Field, finishDictating, forget, leaveField, readDictation, type Recording, useDictation, useDictationStatus, useTold, useWriting } from "@/state/dictation";
import { toast } from "@/state/toasts";
import { Disclosure } from "../first-run/Stuck";
import { SetupProgress } from "../SetupProgress";
import { Button, cx, IconButton, Popover, Spinner } from "../ui";

export function DictateButton({ field, disabled }: { field: Field; disabled?: boolean }) {
  const status = useDictationStatus();
  const recording = useDictation((s) => (s.recording?.field.id === field.id ? s.recording : null));
  const writing = useWriting(field.id);
  const told = useTold(field.id);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const row = status && dictationRow(status);
  const ready = !row;
  // By itself for what is told alone: one left open until it was ready does not come back once it is removed.
  // Not over the dialog the microphone is behind, whose keys it would take: a dot says that it waits.
  useEffect(() => setOpen(!!told && withinReach(button.current!)), [told, ready]);
  useEffect(() => () => leaveField(field.id), [field.id]);
  if (!isTauri) return null;
  // What is being said, or is not written yet, stays in sight whatever becomes of the model.
  if (!recording && !writing && !told && (!status || status.state === "unsupported")) return null;

  // Read, it is over, but for a sound kept until it is written or the user gives it up.
  const waiting = told && (told.again || !open) ? noticeText(told.notice).title : null;
  const close = () => {
    const keyboard = document.activeElement;
    setOpen(false);
    if (told && !told.again) forget(field.id);
    // Left in the bubble, it would be nowhere.
    if (keyboard === document.body || keyboard?.closest("[data-popover]")) field.focus();
  };
  const press = () => {
    if (!waiting && !row) return void dictate(field);
    if (open) return close();
    setOpen(true);
    // One that stopped may have gone on by itself since.
    void readDictation();
  };
  const title = waiting ?? (!row || row.action === "Download" ? `Dictate (${labelOf("dictation.toggle")})` : `Dictate: ${row.title}`);
  return (
    <>
      <span role="status" className="sr-only">{recording ? (recording.since === null ? "Opening the microphone" : "Recording") : writing ? "Writing what you said" : ""}</span>
      {recording ? <Hearing recording={recording} /> : writing ? (
        // What ends it is not where Done was: a second press there would lose the words.
        <span className="inline-flex h-6 items-center gap-1.5 pr-1.5 text-[12px] text-muted" data-dictating={field.id} data-testid="dictate-writing">
          <GiveUp field={field} />
          <Spinner size={12} /> Writing…
        </span>
      ) : (
        // Not for the second press of a double click on Done, whose place it takes once the words are there.
        <IconButton ref={button} title={title} aria-expanded={told || row ? open : undefined} className="relative" onClick={({ detail }) => { if (detail < 2) press(); }} disabled={disabled} data-dictate data-testid="dictate">
          <Mic size={13} />
          {row && !row.action && <Ring percent={row.percent} />}
          {(waiting || row?.action === "Try again") && <span className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-attention" />}
        </IconButton>
      )}
      {open && !recording && !writing && (told ? (
        <Bubble anchor={button} onClose={close}>
          <NoticeCard notice={told.notice} />
          <div className="flex justify-end gap-1.5 empty:hidden">
            {told.again && <>
              <Button size="sm" variant="ghost" onClick={() => { forget(field.id); field.focus(); }}>Forget it</Button>
              <Button size="sm" variant="primary" onClick={() => { told.again!(); field.focus(); }}>Try again</Button>
            </>}
            {noticeText(told.notice).action === "Open System Settings" && (
              <Button size="sm" variant="primary" onClick={() => void openMicrophoneSettings().catch((error) => toast(`Could not open System Settings: ${errorMessage(error)}`, "error"))}>Open System Settings</Button>
            )}
          </div>
        </Bubble>
      ) : row && (
        <Bubble anchor={button} onClose={close}>
          <Offer row={row} onClose={close} />
        </Bubble>
      ))}
    </>
  );
}

/** In the microphone's place while it hears. Its last button is where the microphone was: pressed again, it is done. */
function Hearing({ recording: { field, since, levels } }: { recording: Recording }) {
  return (
    <div role="group" aria-label="Dictation" className="inline-flex h-6 items-center gap-1 rounded-md bg-danger/10 pl-2" data-dictating={field.id} data-testid="dictating">
      {since === null ? <span className="flex items-center gap-1.5 text-[12px] text-muted"><Spinner size={12} /> Opening…</span> : <>
        <span aria-hidden className="flex h-4 items-center gap-[2px]">
          {levels.map((level, index) => <span key={index} className="w-[2px] rounded-full bg-danger" style={{ height: 2 + Math.round(level * 14) }} />)}
        </span>
        <span className="min-w-[30px] px-0.5 text-right text-[12px] text-fg tabular-nums">{spokenFor(Date.now() - since)}</span>
      </>}
      <GiveUp field={field} />
      <Button size="sm" variant="primary" disabled={since === null} onClick={() => finishDictating(field.id)} title={`Write what I said (${labelOf("dictation.toggle")})`} data-testid="dictate-done">Done</Button>
    </div>
  );
}

function GiveUp({ field }: { field: Field }) {
  return <IconButton title="Cancel (Esc)" onClick={() => { cancelDictating(field.id); field.focus(); }} data-testid="dictate-cancel"><X size={13} /></IconButton>;
}

/** How far the download is, around the microphone; turning while that is not known. */
function Ring({ percent }: { percent?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx("absolute inset-0 -rotate-90 text-accent", percent === undefined && "animate-spin motion-reduce:animate-none")} fill="none" strokeWidth={1.75}>
      <circle cx={12} cy={12} r={10.5} className="stroke-line-strong" />
      <circle cx={12} cy={12} r={10.5} stroke="currentColor" strokeLinecap="round" pathLength={100} strokeDasharray={`${percent ?? 25} 100`} />
    </svg>
  );
}

function Bubble({ anchor, onClose, children }: { anchor: RefObject<HTMLButtonElement | null>; onClose: () => void; children: React.ReactNode }) {
  return (
    <Popover anchor={anchor} width={300} height={150} onClose={onClose} className="gap-2.5 p-3" testId="dictate-bubble">
      {children}
    </Popover>
  );
}

/** What is needed before one can speak. One button throughout, which keeps the keyboard. */
function Offer({ row, onClose }: { row: SetupRow; onClose: () => void }) {
  const asking = useDictation((s) => s.asking);
  const about = useId();
  return (
    <>
      <div id={about}><SetupProgress row={row} /></div>
      <div className="flex justify-end gap-1.5">
        {row.action && <Button size="sm" variant="ghost" onClick={onClose}>Not now</Button>}
        <Button size="sm" variant={row.action ? "primary" : "secondary"} busy={asking} onClick={() => (row.action ? void downloadDictation() : onClose())} aria-describedby={about} data-autofocus data-testid="dictate-download">
          {row.action ?? "Hide"}
        </Button>
      </div>
    </>
  );
}

function NoticeCard({ notice }: { notice: Notice }) {
  const { title, detail, answer } = noticeText(notice);
  return (
    <div role="alert">
      <div className="text-[12.5px] text-fg">{title}</div>
      <p className="text-[11.5px] leading-snug text-muted selectable">{detail}</p>
      {answer && <Disclosure label="Show details"><p className="font-mono text-[11px] break-words text-muted selectable">{answer}</p></Disclosure>}
    </div>
  );
}
