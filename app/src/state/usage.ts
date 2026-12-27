import { useEffect } from "react";
import { loadUsage, useApp } from "./app";

const POLL_MS = 120_000;

/**
 * Keeps the agents' plan limits and logins read while the sidebar is there, open or folded: a login
 * lost is told in both. The daemon asks the agents at most every five minutes, and after a turn.
 */
export function useFollowUsage() {
  const connected = useApp((s) => s.connection.status === "open");
  useEffect(() => {
    if (!connected) return;
    // A failed read keeps the last one.
    const load = () => void loadUsage().catch(() => {});
    load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener("focus", load);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [connected]);
}
