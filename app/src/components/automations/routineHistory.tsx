// An automation's runs and versions, as last read.

import type { RoutineHistory, RoutineInfo } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { errorMessage } from "@/lib/rpc";
import { client, useApp } from "@/state/app";
import { Button } from "../ui";

export type HistoryLoad = { history: RoutineHistory | null; error: string; retry: () => void };

export function useRoutineHistory(routine: RoutineInfo): HistoryLoad {
  const [history, setHistory] = useState<RoutineHistory | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // A run's chat changing status (it ends, it asks) shows in its row.
  const runStatuses = useApp((s) =>
    Object.values(s.chats)
      .filter((chat) => chat.workspace_id === routine.workspace_id)
      .map((chat) => `${chat.id}:${chat.status}:${chat.closed}`)
      .join(","),
  );
  const connected = useApp((s) => s.connection.status === "open");
  useEffect(() => {
    // Read again once back: nothing was heard meanwhile.
    if (!connected) return;
    let current = true;
    setError("");
    client.call("routine.history", { routine: routine.id }).then(
      (result) => {
        if (current) setHistory(result);
      },
      (reason) => {
        if (current) setError(errorMessage(reason));
      },
    );
    return () => {
      current = false;
    };
  }, [routine.id, routine.version, routine.last_run?.chat_id, runStatuses, attempt, connected]);
  return { history, error, retry: () => setAttempt((n) => n + 1) };
}

export function ReadError({ label, error, retry }: { label: string; error: string; retry: () => void }) {
  return (
    <p role="alert" className="flex items-center gap-2 text-[12px] text-danger">
      Could not load {label}. {error}{" "}
      <Button size="xs" onClick={retry}>
        Retry
      </Button>
    </p>
  );
}
