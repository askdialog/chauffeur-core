// What is being said, asked of the daemon again and again as it is said, for the user to see it. Nothing
// depends on it: the words are written from the whole sound once they are done, so what goes wrong here
// only ends it, and nobody is told.

import type { DictationPreviewParams, DictationPreviewResult } from "@chauffeur/protocol";
import { spaced } from "./caret";

/** At most one question in this long. */
const EVERY_MS = 1000;
/** An answer later than this shows that the computer does not keep up. */
const LATE_MS = 5000;

const follows = (words: string, text: string): string => (text ? words + spaced(words, text, "") : words);

/**
 * Made as the microphone is pressed, which gets the model ready. What it returns is to be called all the
 * time it hears, with when it began to: that is when the next question goes, if the last one is answered.
 */
export function livePreview({ read, ask, show }: {
  /** The sound from a sample on. */
  read: (from: number) => Promise<string>;
  ask: (params: DictationPreviewParams) => Promise<DictationPreviewResult>;
  /** All that was said so far. */
  show: (words: string) => void;
}): (since: number) => void {
  let asked = Date.now();
  let waiting = true;
  let over = false;
  /** What nothing said later changes: its text, and where it ends. Its sound is not sent again. */
  let settled = "";
  let from = 0;
  const end = () => { over = true; };
  /** An answer is there: whether it is in time, or the last one. */
  const inTime = () => {
    waiting = false;
    over ||= Date.now() - asked > LATE_MS;
    return !over;
  };
  ask({ audio: "" }).then(inTime).catch(end);
  const question = async () => {
    const answer = await ask({ audio: await read(from) });
    if (!inTime()) return;
    if (answer.settled) {
      settled = follows(settled, answer.settled.text.trim());
      from += answer.settled.samples;
    }
    show(follows(settled, answer.text.trim()));
  };
  return (since) => {
    const now = Date.now();
    if (waiting || over || now - Math.max(asked, since) < EVERY_MS) return;
    asked = now;
    waiting = true;
    question().catch(end);
  };
}
