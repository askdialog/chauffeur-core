// The board's note being edited in the Tasks view (docs/adr/workspace-board.md): its markdown, replaced whole
// at the version read. The draft is the session's: it stays while the view is hidden or its group folded.

import type { BoardNote } from "@chauffeur/protocol";
import { type RefObject, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { type NoteDraft, noteUnchanged, refusalText, refusedNote } from "@/lib/board";
import type { WorkspaceSession } from "@/state/session";
import { Markdown } from "../Markdown";
import { Button } from "../ui";

type NoteEditing = {
  /** What opens the editor, focused again once it closes. */
  opener: RefObject<HTMLButtonElement | null>;
  field: RefObject<HTMLTextAreaElement | null>;
  edit: (note: BoardNote) => void;
  type: (text: string) => void;
  save: () => Promise<void>;
  close: () => void;
};

/** The note's draft, null while it is not edited, and what is done to it. */
export function useNoteEditing(session: WorkspaceSession): [NoteDraft | null, NoteEditing] {
  const draft = useSyncExternalStore(session.subscribe, () => session.noteDraft);
  // Where the focus goes once the editor opens, closes or is refused: never when the view only shows again.
  const focusNext = useRef<"field" | "opener" | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focusNext.current === "field" ? field.current : focusNext.current === "opener" ? opener.current : null;
    focusNext.current = null;
    target?.focus();
  }, [draft]);
  const editing = useMemo<NoteEditing>(() => {
    const close = () => {
      focusNext.current = "opener";
      session.setNoteDraft(null);
    };
    return {
      opener,
      field,
      close,
      edit: (note) => {
        focusNext.current = "field";
        session.setNoteDraft({ text: note.text, version: note.version, changed: null, error: null, saving: false });
      },
      type: (text) => {
        if (session.noteDraft) session.setNoteDraft({ ...session.noteDraft, text });
      },
      save: async () => {
        const sent = session.noteDraft;
        if (!sent) return;
        session.setNoteDraft({ ...sent, saving: true });
        try {
          await session.updateBoard([{ op: "set_note", text: sent.text, version: sent.version }]);
          close();
        } catch (error) {
          focusNext.current = "field";
          session.setNoteDraft(refusedNote(sent, error));
        }
      },
    };
  }, [session]);
  return [draft, editing];
}

/**
 * The note's markdown being edited; Save is offered once the text differs from the note. Locked
 * (the workspace archived or its machine gone meanwhile), the text stays to be read or copied.
 */
export function NoteEditor({ draft, note, editing, locked }: { draft: NoteDraft; note: BoardNote; editing: NoteEditing; locked: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      {draft.changed && (
        <div className="rounded-md border border-attention/40 p-3" data-testid="note-changed">
          <p role="alert" className="text-[12px] text-attention">
            The note changed while you were editing it. It now reads as below; Save again replaces it with your text.
          </p>
          <div className="mt-2 max-h-40 overflow-y-auto border-t border-line pt-2">
            {draft.changed.text.trim() ? <Markdown text={draft.changed.text} /> : <p className="text-[12px] text-muted">It is now empty.</p>}
          </div>
        </div>
      )}
      <textarea
        ref={editing.field}
        aria-label="Note"
        spellCheck={false}
        readOnly={draft.saving || locked}
        value={draft.text}
        placeholder="Context, decisions, links: markdown"
        onChange={(event) => editing.type(event.target.value)}
        className="min-h-[200px] w-full resize-y rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-accent/60"
        data-testid="note-text"
      />
      {draft.error && (
        <p role="alert" className="selectable text-[12px] text-danger" data-testid="note-error">
          {refusalText("Could not save the note", draft.error)}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={draft.saving} onClick={editing.close} data-testid="note-cancel">
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          busy={draft.saving}
          disabled={noteUnchanged(draft, note) || locked}
          onClick={() => void editing.save()}
          data-testid="note-save"
        >
          Save
        </Button>
      </div>
    </div>
  );
}
