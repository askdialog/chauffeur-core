// The daemon's settings where the user changes them, the Settings window and the reviews' page: read
// as one of them opens, then changed one after the other, the rest of the app following
// (`applySettings`).

import { useCallback, useEffect, useRef, useState } from "react";
import type { AppSettings, SettingsUpdate } from "@chauffeur/protocol";
import { errorMessage } from "@/lib/rpc";
import { applySettings, client, loadAllRepos } from "./app";

/** True once the daemon took the change. A function works out what is written whole, part of it kept, from what the daemon holds then: another window may have changed that part. */
export type Update = (change: SettingsUpdate | ((now: AppSettings) => SettingsUpdate)) => Promise<boolean>;

export function useDaemonSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  /** Why they could not be read. */
  const [error, setError] = useState<string | null>(null);
  /** Why the last change was refused, until another one or `forget`. */
  const [refused, setRefused] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  const read = useCallback(() => {
    setError(null);
    client.call("settings.get", {}).then(setSettings).catch((failure: unknown) => setError(errorMessage(failure)));
  }, []);
  useEffect(read, [read]);
  const forget = () => setRefused(null);
  const send: Update = async (change) => {
    forget();
    try {
      const asked = typeof change === "function" ? change(await client.call("settings.get", {})) : change;
      const next = await client.call("settings.set", asked);
      setSettings(next);
      applySettings(next);
      // The create dialog's preselected repos.
      if (asked.workspaces) void loadAllRepos();
      return true;
    } catch (failure) {
      setRefused(errorMessage(failure));
      return false;
    }
  };
  const update: Update = (change) => {
    setWaiting((count) => count + 1);
    const done = turn.current.then(() => send(change)).finally(() => setWaiting((count) => count - 1));
    turn.current = done;
    return done;
  };
  return { settings, error, refused, forget, busy: waiting > 0, read, update };
}
