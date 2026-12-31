// Each workspace's pull requests, for the sidebar's rows: what the open workspace's header last
// read, and `pr.overview` every few seconds while the sidebar shows them (Settings › Appearance & keyboard).
// The daemon asks GitHub once per call for the open PRs of all of them and reads again only the
// workspaces whose PRs changed, so the user's GitHub quota holds at this pace.

import type { PrInfo } from "@chauffeur/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { client, useApp } from "./app";

/** By workspace, as last read; absent until read. */
export const useWorkspacePrs = create<Record<string, PrInfo[]>>(() => ({}));

export function recordPrs(workspace: string, prs: PrInfo[]) {
  useWorkspacePrs.setState({ [workspace]: prs });
}

/** Between the end of one `pr.overview` and the next. The daemon may answer with what it read up to
 * 10 s earlier for another window: a change shows within 30 s. */
const PACE = 20_000;
const MERGE_PACE = 30_000;

function onVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

/** Whether the window shows: a poll that asks GitHub stops while it is hidden (the Mac asleep, the
 *  window minimised or behind another space) and asks once when it shows again. */
export function useWindowShown(): boolean {
  return useSyncExternalStore(onVisibility, () => !document.hidden);
}

/** The overview already detects merges. When the badges are hidden, keep watching
 *  known open PRs so a merge can wake the workspace and its parent. */
export function useSidebarPrOverview(on: boolean) {
  const connected = useApp((s) => s.connection.status === "open");
  const shown = useWindowShown();
  useEffect(() => {
    if (!connected || !shown) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        if (!on) {
          await client.call("pr.check_merges", {});
          return;
        }
        const { workspaces } = await client.call("pr.overview", {});
        if (cancelled) return;
        useWorkspacePrs.setState(Object.fromEntries(workspaces.map((w) => [w.workspace, w.prs])));
      } catch {
        // Keep the last reading and retry on the next poll.
      } finally {
        if (!cancelled) timer = setTimeout(load, on ? PACE : MERGE_PACE);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [on, connected, shown]);
}
