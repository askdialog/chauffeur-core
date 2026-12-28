// Spotlight's state of the workspaces folder, shared by the Settings row, the onboarding step, the
// suggestion and the guide (docs/adr/spotlight-exclusion-guided.md). Asked only while one of them
// shows: never in the background.

import { useEffect } from "react";
import type { SpotlightStatus } from "@chauffeur/protocol";
import { create } from "zustand";
import { errorMessage } from "@/lib/rpc";
import { DONE_MS, offerExclusion, RECHECK_MS, stillChecking } from "@/lib/spotlight";
import { client } from "./app";
import { toast } from "./toasts";

type Spotlight = {
  status: SpotlightStatus | null;
  /** The guided panel is open. */
  guide: boolean;
  /** The one-time suggestion shows, after a workspace's creation. */
  suggestion: boolean;
};

export const useSpotlight = create<Spotlight>(() => ({ status: null, guide: false, suggestion: false }));

export async function refreshSpotlight(): Promise<SpotlightStatus | null> {
  try {
    const status = await client.call("spotlight.status", {});
    useSpotlight.setState({ status });
    return status;
  } catch {
    // The row keeps its last state; the next look asks again.
    return useSpotlight.getState().status;
  }
}

/** Spotlight's state while the caller shows; asked again every few seconds only while it is not
 *  known yet, and when the window comes back to the front. */
export function useSpotlightStatus(): SpotlightStatus | null {
  const status = useSpotlight((s) => s.status);
  const checking = stillChecking(status);
  useEffect(() => {
    void refreshSpotlight();
    const onFocus = () => void refreshSpotlight();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (!checking) return;
    const timer = setInterval(() => void refreshSpotlight(), RECHECK_MS);
    return () => clearInterval(timer);
  }, [checking]);
  return status;
}

/** The one-time offer was made: it never shows again (Settings › This Mac keeps the line). */
export function markSpotlightOffered(): void {
  const { status } = useSpotlight.getState();
  if (status) useSpotlight.setState({ status: { ...status, offered: true } });
  client.call("spotlight.dismiss", {}).catch(() => {});
}

/** Opens System Settings on Spotlight and the folder in Finder, with the guide beside them. */
export async function excludeFromSpotlight(): Promise<void> {
  useSpotlight.setState({ guide: true, suggestion: false });
  try {
    await client.call("spotlight.exclude", {});
  } catch (error) {
    toast(`Could not open System Settings: ${errorMessage(error)}`, "error");
  }
}

export function closeSpotlightGuide(): void {
  useSpotlight.setState({ guide: false });
}

export function closeSpotlightSuggestion(): void {
  useSpotlight.setState({ suggestion: false });
}

/** After a workspace's creation, for whoever is past the onboarding: the suggestion, once, only
 *  while Spotlight indexes the folder. A state not known yet waits for the next creation. */
export async function suggestSpotlightExclusion(): Promise<void> {
  const known = useSpotlight.getState().status;
  if (known?.offered || known?.state === "unsupported") return;
  const status = await refreshSpotlight();
  if (!offerExclusion(status)) return;
  useSpotlight.setState({ suggestion: true });
  markSpotlightOffered();
}

/** While the guide is open: the state every few seconds; Done, then closed, once excluded. */
export function useSpotlightGuide(): { status: SpotlightStatus | null; done: boolean } {
  const open = useSpotlight((s) => s.guide);
  const status = useSpotlight((s) => s.status);
  const done = open && status?.state === "excluded";
  useEffect(() => {
    if (!open || done) return;
    void refreshSpotlight();
    const timer = setInterval(() => void refreshSpotlight(), RECHECK_MS);
    return () => clearInterval(timer);
  }, [open, done]);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(closeSpotlightGuide, DONE_MS);
    return () => clearTimeout(timer);
  }, [done]);
  return { status, done };
}
