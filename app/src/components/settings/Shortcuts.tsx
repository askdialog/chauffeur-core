// Every keyboard shortcut of the app with its keys, and the recorder that changes them
// (`[keyboard.bindings]` of settings.toml): Settings › Appearance & keyboard.

import type { ShortcutId } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { isMac, kbd } from "@/lib/keys";
import { setMenuKeys } from "@/lib/native";
import { conflictsOf, keysOf, labelOf, rebind, recordBinding, RESERVED, SHORTCUT_IDS, SHORTCUTS } from "@/lib/shortcuts";
import { useApp } from "@/state/app";
import { Button, cx } from "../ui";
import { useSettings } from "./Row";

/** The shortcuts' keys: click one's keys, then press the new ones. */
export function ShortcutsPanel() {
  const { now, update, busy } = useSettings();
  const { bindings, binding_errors } = now.settings.keyboard;
  const member = useApp((s) => s.identity?.member ?? false);
  // The shortcut whose keys are being recorded, the keys held so far, and why the last ones were refused.
  const [recording, setRecording] = useState<{ id: ShortcutId; typed?: string; refused?: string } | null>(null);
  const recordingId = recording?.id ?? null;
  // The macOS menu would take its keys (⌘W, ⌘,…) before the recorder.
  const suspendMenu = recordingId !== null;
  useEffect(() => {
    if (!suspendMenu) return;
    setMenuKeys({ recording: true });
    return () => setMenuKeys({ recording: false });
  }, [suspendMenu]);
  useEffect(() => {
    if (!recordingId) return;
    const cancel = () => setRecording(null);
    // Before every other listener: the keys pressed are the new binding, not a shortcut.
    const onKey = (event: KeyboardEvent) => {
      // Tab moves the focus on, as anywhere else, and so ends the recording.
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey) return cancel();
      event.preventDefault();
      event.stopImmediatePropagation();
      const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (event.key === "Escape" && bare) return cancel();
      if (event.key === "Backspace" && bare) {
        cancel();
        if (bindings[recordingId] !== undefined) void update(({ keyboard }) => {
          const { [recordingId]: _, ...others } = keyboard.bindings;
          return { keyboard: { bindings: others } };
        });
        return;
      }
      const { typed, keys, refused } = recordBinding(event);
      if (!keys) return setRecording({ id: recordingId, typed, refused });
      cancel();
      void update(({ keyboard }) => ({ keyboard: { bindings: rebind(keyboard.bindings, recordingId, keys) } }));
    };
    // Letting a modifier go shows the ones still held.
    const onKeyUp = (event: KeyboardEvent) => {
      const { typed, keys, refused } = recordBinding(event);
      if (keys || refused) return;
      setRecording((current) => current && { ...current, typed: typed === "…" ? undefined : typed });
    };
    // A click elsewhere, or the window left, ends it; a click on its own keys toggles it (onClick).
    const onPointer = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest?.("[data-recording]")) cancel();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("blur", cancel);
    };
  }, [recordingId, bindings, update]);
  const changed = Object.keys(bindings).length > 0 || binding_errors.length > 0;
  const reserved = Object.keys(RESERVED)
    .filter((keys) => isMac || !keys.startsWith("⌃"))
    .map((keys) => kbd(keys))
    .join(", ");
  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-[12px] leading-relaxed text-muted">
          Click a shortcut&apos;s keys, then press the new ones: Esc cancels, ⌫ goes back to the first ones. {reserved} stay the system&apos;s and the terminal&apos;s.
          {!isMac &&
            " In the terminal, the default Ctrl keys stay the shell's (Ctrl+T, Ctrl+W…), except those that switch tabs or views and open or close terminals; keys you set are the app's there too."}
        </p>
        <Button size="sm" disabled={busy || !changed} onClick={() => void update({ keyboard: { bindings: {} } })} data-testid="shortcuts-reset">
          Reset all
        </Button>
      </div>
      {binding_errors.map((error) => (
        <p key={error} className="text-[12px] text-danger selectable">
          {error}
        </p>
      ))}
      <div className="divide-y divide-line rounded-md border border-line bg-raised" data-testid="shortcuts">
        {SHORTCUT_IDS.filter((id) => keysOf(id, isMac, {}).length > 0 && (member || id !== "office.show")).map((id) => {
          const shortcut = SHORTCUTS[id];
          const own = shortcut.fixed ? undefined : bindings[id as ShortcutId];
          const conflicts = conflictsOf(id, isMac, bindings);
          const mine = recording?.id === id ? recording : null;
          return (
            <div key={id} className="flex items-center justify-between gap-3 px-3 py-1.5" data-testid={`shortcut-${id}`}>
              <span className="min-w-0">
                <span className="block text-[12.5px] text-fg">{shortcut.label}</span>
                <span className="block text-[11px] text-faint">
                  {shortcut.where}
                  {own !== undefined && ` · default ${labelOf(id, isMac, {})}`}
                </span>
                {conflicts.length > 0 && (
                  <span className="block text-[11px] text-attention">Same keys as {conflicts.map((other) => SHORTCUTS[other].label).join(", ")}</span>
                )}
                {mine?.refused && (
                  <span className="block text-[11px] text-danger" data-testid={`shortcut-refused-${id}`}>
                    {mine.refused}
                  </span>
                )}
              </span>
              {shortcut.fixed ? (
                <span className="shrink-0 text-[11.5px] text-faint">{labelOf(id)}</span>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={(event) => {
                    // WebKit leaves a clicked button without the focus; Tab goes on from here.
                    event.currentTarget.focus();
                    setRecording(mine ? null : { id: id as ShortcutId });
                  }}
                  data-popover={mine ? "" : undefined}
                  data-recording={mine ? "" : undefined}
                  className={cx(
                    "shrink-0 rounded border px-1.5 py-0.5 text-[11.5px]",
                    mine ? "border-accent text-fg" : own !== undefined ? "border-line-strong text-fg" : "border-line text-muted hover:text-fg",
                  )}
                  data-testid={`shortcut-keys-${id}`}
                >
                  {mine ? (mine.typed ?? "Press keys…") : labelOf(id, isMac, bindings)}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
