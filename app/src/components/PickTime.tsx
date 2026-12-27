// The dialog behind "Pick a time…", wherever the user asks for it: a menu closes before it opens.

import { useState } from "react";
import { create } from "zustand";
import { fieldValue, momentText, pickable } from "@/lib/later";
import { Button, inputClass, Modal } from "./ui";

type Asked = { name: string; onPick: (until: Date) => void };

const useAsked = create<{ asked: Asked | null }>(() => ({ asked: null }));

/** Asks the user when to remind them of something, by its name. */
export const pickTime = (name: string, onPick: Asked["onPick"]) => useAsked.setState({ asked: { name, onPick } });

export function PickTime() {
  const asked = useAsked((s) => s.asked);
  return asked && <Dialog {...asked} onClose={() => useAsked.setState({ asked: null })} />;
}

function Dialog({ name, onPick, onClose }: Asked & { onClose: () => void }) {
  // The next full hour, to start from.
  const [value, setValue] = useState(() => {
    const now = new Date();
    return fieldValue(new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1));
  });
  const [refused, setRefused] = useState(false);
  const now = new Date();
  const { min, max } = pickable(now);
  const at = new Date(value);
  // An unfinished date is no date.
  const possible = at >= min && at <= max;
  const pick = () => {
    // As of now, however long the dialog was open.
    if (!possible || at <= new Date()) return setRefused(true);
    onClose();
    onPick(at);
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={`Remind me of ${name}`}
      width={380}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={pick}>
            Remind me
          </Button>
        </>
      }
    >
      <div className="text-[12.5px] text-muted">
        <label className="block space-y-1.5">
          <span>Day and time</span>
          <input
            autoFocus
            type="datetime-local"
            className={inputClass}
            min={fieldValue(min)}
            max={fieldValue(max)}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setRefused(false);
            }}
            // A date field submits no form by itself.
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              pick();
            }}
            aria-invalid={refused || undefined}
            data-testid="reminder-time"
          />
        </label>
        {refused ? (
          <p role="alert" className="mt-2 text-danger">
            Choose a moment to come, {momentText(max, now)} at the latest.
          </p>
        ) : (
          // The field writes a date in the order of the web view's language, which may be another day in the user's.
          <p className="mt-2">{possible ? `It comes back ${momentText(at, now)}.` : "\u00a0"}</p>
        )}
      </div>
    </Modal>
  );
}
