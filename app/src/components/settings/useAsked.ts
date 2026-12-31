import { useEffect, useState } from "react";

export interface Asked<T> {
  answer: T | null;
  /** Why there is no answer: it is on its way, or none came. Null with one, or with nothing to ask. */
  waits: "asking" | "silent" | null;
  again: () => void;
}

/** The last answer to each question: what shows it opens on it, and asks again behind. */
const known = new Map<string, unknown>();

/** Another part of Settings heard the answer to `question`, or made the last one wrong (null). */
export function learn(question: string, answer: unknown) {
  if (answer === null) known.delete(question);
  else known.set(question, answer);
}

/**
 * What `ask` answers to `question`, asked as what shows it opens, then every `every` ms if given; null when there is
 * nothing to ask.
 */
export function useAsked<T>(question: string, ask: (() => Promise<T>) | null, every?: number): Asked<T> {
  const last = () => (ask && (known.get(question) as T | undefined)) ?? null;
  const [answer, setAnswer] = useState<T | null>(last);
  const [silent, setSilent] = useState(false);
  const [times, setTimes] = useState(1);
  useEffect(() => {
    let left = false;
    const hear = (next: T | null) => {
      // Asked before the page closed, or before what it is about changed: another answer may be in.
      if (left) return;
      learn(question, next);
      setAnswer(next);
      setSilent(next === null);
    };
    setAnswer(last());
    setSilent(false);
    const asks = () => void ask?.().then(hear, () => hear(null));
    asks();
    const timer = every && setInterval(asks, every);
    return () => {
      left = true;
      if (timer) clearInterval(timer);
    };
  }, [question, ask === null, times]);
  return { answer, waits: !ask || answer ? null : silent ? "silent" : "asking", again: () => setTimes(times + 1) };
}
