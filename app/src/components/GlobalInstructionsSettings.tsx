// Settings › Global instructions (docs/adr/memory-in-the-agents-own-files.md): the rules every
// chat follows whatever the repo, in Claude Code's and Codex's own files, which the daemon reads
// and changes in place. Read again each time the section opens and after each change.

import type { GlobalInstructions, Instruction, InstructionAgent, InstructionChange } from "@chauffeur/protocol";
import { Pencil, Plus, Share2, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { AGENT_NAMES, changedMeanwhile, changeParams, holders, instructionParts, place, placesOf, repeatedWords, rowKey, writable } from "@/lib/globalInstructions";
import { errorMessage } from "@/lib/rpc";
import { client, toast } from "@/state/app";
import { Button, Field, inputClass, Spinner } from "./ui";

type Target = "both" | InstructionAgent;
type Outcome = true | string | null;

const PARTS: Array<{ part: Target; title: string }> = [
  { part: "both", title: "In both" },
  { part: "claude", title: "Claude Code only" },
  { part: "codex", title: "Codex only" },
];

export function GlobalInstructionsSettings() {
  const [all, setAll] = useState<GlobalInstructions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => {
    setLoadError(null);
    client.call("instructions.get", {}).then(setAll).catch((error: unknown) => setLoadError(errorMessage(error)));
  };
  useEffect(load, []);
  // After a refusal: the page keeps what it shows, and what was typed, when the files cannot be
  // read again.
  const reload = () => {
    client.call("instructions.get", {}).then(setAll).catch((error: unknown) => toast(`Could not read the instruction files again: ${errorMessage(error)}`, "error"));
  };

  /** Sends a change: true once written, else why not, or null when a file changed meanwhile: the
   *  page then shows it again as it now is, and what the user typed stays for another try. */
  const apply = async (change: InstructionChange): Promise<Outcome> => {
    if (!all) return "Not loaded yet";
    setBusy(true);
    try {
      setAll(await client.call("instructions.change", changeParams(all, change)));
      return true;
    } catch (error) {
      if (changedMeanwhile(error)) {
        toast(errorMessage(error), "error");
        reload();
        return null;
      }
      return errorMessage(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="global-instructions-settings">
      <div>
        <div className="mb-1 font-medium text-fg">Global instructions</div>
        <p className="text-[12px] leading-relaxed text-muted">
          What every chat follows whatever the repo, such as the language to answer in. They live in the agents' own files, which Chauffeur changes in place and keeps no copy of: the same rules hold in a terminal.
        </p>
      </div>
      {loadError && !all ? (
        <div role="alert" className="flex items-center gap-2 text-[12px] text-danger">
          <span className="selectable">Could not read the instruction files: {loadError}</span>
          <Button size="sm" onClick={load}>Retry</Button>
        </div>
      ) : !all ? (
        <Spinner />
      ) : (
        <>
          <Files all={all} />
          <AddInstruction all={all} busy={busy} apply={apply} />
          {PARTS.map(({ part, title }) => (
            <Part key={part} all={all} part={part} title={title} busy={busy} apply={apply} />
          ))}
        </>
      )}
    </div>
  );
}

function Files({ all }: { all: GlobalInstructions }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-line p-3 text-[12px]" data-testid="instruction-files">
      {(["claude", "codex"] as const).map((agent) => {
        const file = all[agent];
        return (
          <div key={agent} data-testid={`instruction-file-${agent}`}>
            <span className="text-muted">{AGENT_NAMES[agent]} reads </span>
            <span className="selectable font-mono text-fg">{file.path}</span>
            {file.replaces && <span className="text-muted">, in place of <span className="selectable font-mono">{file.replaces}</span></span>}
            {!file.version && !file.problem && <span className="text-muted">: no file yet, made when you add to it</span>}
            {file.problem && <p role="alert" className="mt-0.5 text-danger selectable">{file.problem}</p>}
          </div>
        );
      })}
      <p className="text-muted" data-testid="instruction-file-vibe">Mistral Vibe has no global instruction file: its chats get neither of these.</p>
    </div>
  );
}

function AddInstruction({ all, busy, apply }: { all: GlobalInstructions; busy: boolean; apply: (change: InstructionChange) => Promise<Outcome> }) {
  const open = writable(all);
  const targets: Target[] = open.length === 2 ? ["both", "claude", "codex"] : open;
  const [text, setText] = useState("");
  const [target, setTarget] = useState<Target>("both");
  const [error, setError] = useState<string | null>(null);
  const chosen = targets.includes(target) ? target : targets[0];
  if (!chosen) return null;
  const add = async () => {
    setError(null);
    const done = await apply({ kind: "add", text, agents: chosen === "both" ? ["claude", "codex"] : [chosen] });
    if (done === true) setText("");
    else if (done) setError(done);
  };
  return (
    <div className="flex flex-col gap-2" data-testid="instruction-add">
      <Field label="New instruction">
        <textarea
          className={`${inputClass} h-auto resize-y py-1.5`}
          rows={2}
          value={text}
          onChange={(event) => { setText(event.target.value); setError(null); }}
          placeholder="Answer in French."
          readOnly={busy}
          data-testid="instruction-new"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-1.5">
        <div
          className="flex gap-1.5"
          role="radiogroup"
          aria-label="Add it to"
          onKeyDown={(event) => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
            if (!step) return;
            event.preventDefault();
            const next = targets[(targets.indexOf(chosen) + step + targets.length) % targets.length] ?? chosen;
            setTarget(next);
            event.currentTarget.querySelector<HTMLElement>(`[data-testid="instruction-target-${next}"]`)?.focus();
          }}
        >
          {targets.map((option) => (
            <Button key={option} size="sm" role="radio" aria-checked={chosen === option} tabIndex={chosen === option ? 0 : -1} variant={chosen === option ? "primary" : "secondary"} onClick={() => setTarget(option)} data-testid={`instruction-target-${option}`}>
              {option === "both" ? "Both" : AGENT_NAMES[option]}
            </Button>
          ))}
        </div>
        <Button size="sm" className="ml-auto" disabled={!text.trim() || busy} onClick={() => void add()} data-testid="instruction-add-button"><Plus size={13} /> Add</Button>
      </div>
      {error && <p role="alert" className="text-[11.5px] text-danger selectable" data-testid="instruction-add-error">{error}</p>}
    </div>
  );
}

function Part({ all, part, title, busy, apply }: { all: GlobalInstructions; part: Target; title: string; busy: boolean; apply: (change: InstructionChange) => Promise<Outcome> }) {
  const list = instructionParts(all)[part];
  const repeated = repeatedWords(all);
  return (
    <section className="flex flex-col gap-2" data-testid={`instructions-${part}`}>
      <h3 className="text-[12px] font-medium text-muted">{title} <span className="text-faint">{list.length}</span></h3>
      {list.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-2 text-[12px] text-muted">
          {part === "both" ? "No instruction is in both files." : `Every instruction of ${AGENT_NAMES[part]}'s file is in the other one too.`}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {list.map((instruction) => (
            <InstructionRow key={rowKey(instruction, all, repeated)} all={all} instruction={instruction} busy={busy} apply={apply} />
          ))}
        </ul>
      )}
    </section>
  );
}

function InstructionRow({ all, instruction, busy, apply }: { all: GlobalInstructions; instruction: Instruction; busy: boolean; apply: (change: InstructionChange) => Promise<Outcome> }) {
  const agents = holders(instruction);
  const open = writable(all);
  const changeable = agents.every((agent) => open.includes(agent));
  const other: InstructionAgent | null = agents.length === 1 ? (agents[0] === "claude" ? "codex" : "claude") : null;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(instruction.text);
  const [error, setError] = useState<string | null>(null);
  const run = async (change: InstructionChange, after?: () => void) => {
    setError(null);
    const done = await apply(change);
    if (done === true) after?.();
    else if (done) setError(done);
  };
  // Each file's headings, named by agent when both hold it and their headings differ.
  const places = agents.map((agent) => ({ agent, at: place(instruction[agent]) }));
  const where = new Set(places.map((p) => p.at)).size > 1
    ? places.filter((p) => p.at).map((p) => `${AGENT_NAMES[p.agent]}: ${p.at}`)
    : places.slice(0, 1).map((p) => p.at).filter(Boolean);
  const remove = () => {
    const files = agents.map((agent) => all[agent].path).join(" and ");
    if (window.confirm(`Remove this instruction from ${files}?`)) void run({ kind: "remove", text: instruction.text, at: placesOf(instruction) });
  };
  return (
    <li className="flex flex-col gap-2 rounded-md border border-line p-3" data-testid="instruction">
      {editing ? (
        <textarea
          className={`${inputClass} h-auto resize-y py-1.5`}
          aria-label="Instruction"
          rows={Math.min(10, Math.max(2, text.split("\n").length))}
          value={text}
          onChange={(event) => { setText(event.target.value); setError(null); }}
          readOnly={busy}
          autoFocus
          data-testid="instruction-text"
        />
      ) : (
        <p className="selectable whitespace-pre-wrap text-[12.5px] text-fg" data-testid="instruction-shown">{instruction.text}</p>
      )}
      {where.length > 0 && <p className="-mt-1 text-[11px] text-muted" data-testid="instruction-place">{where.join(" · ")}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {editing ? (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setText(instruction.text); setError(null); }}>Cancel</Button>
            <Button size="sm" variant="primary" busy={busy} disabled={!text.trim() || text === instruction.text} onClick={() => void run({ kind: "edit", text: instruction.text, new_text: text, at: placesOf(instruction) }, () => setEditing(false))} data-testid="instruction-save">Save</Button>
          </>
        ) : changeable && (
          <>
            {other && open.includes(other) && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run({ kind: "share", text: instruction.text, from: placesOf(instruction)[0] })} data-testid="instruction-share">
                <Share2 size={12} /> Add to {AGENT_NAMES[other]}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)} data-testid="instruction-edit"><Pencil size={12} /> Edit</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={remove} data-testid="instruction-remove"><Trash2 size={12} /> Remove</Button>
          </>
        )}
      </div>
      {error && <p role="alert" className="text-[11.5px] text-danger selectable" data-testid="instruction-error">{error}</p>}
    </li>
  );
}
