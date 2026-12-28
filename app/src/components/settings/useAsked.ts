import { useEffect, useState } from "react";

export interface Asked<T> {
  answer: T | null;
  /** Why there is no answer: it is on its way, or none came. Null with one, or with nothing to ask. */
  waits: "asking" | "silent" | null;
  again: () => void;
}

/** What `ask` answers, asked as what shows it opens and again when `about` changes; null when there is nothing to ask. */
export function useAsked<T>(ask: (() => Promise<T>) | null, about = ""): Asked<T> {
  const [answer, setAnswer] = useState<T | null>(null);
  const [silent, setSilent] = useState(false);
  const [times, setTimes] = useState(1);
  useEffect(() => {
    let left = false;
    setAnswer(null);
    setSilent(false);
    ask?.().then((next) => {
      if (!left) setAnswer(next);
    }).catch(() => {
      if (!left) setSilent(true);
    });
    return () => {
      left = true;
    };
  }, [about, ask === null, times]);
  return { answer, waits: !ask || answer ? null : silent ? "silent" : "asking", again: () => setTimes(times + 1) };
}
