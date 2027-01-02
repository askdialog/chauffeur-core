// Where words that take a moment to come (what was dictated) go in a message: where its caret was once
// the user was done, whatever is written meanwhile, and in that message alone.

/** `text` as it goes between what is before and after it: with a space where it would stick to a word. */
export function spaced(before: string, text: string, after: string): string {
  const start = /[\p{L}\p{N}.,;:!?…%)\]}”’»]$/u.test(before) ? " " : "";
  const end = /^[\p{L}\p{N}([{“‘«]/u.test(after) ? " " : "";
  return `${start}${text}${end}`;
}

/** A message as its field left it: what it held, and the selection the words go over. */
export type Left = { text: string; start: number; end: number };

/** Where words still to come go. */
export type Place = {
  /** Its message outlives its field: the words are written there all the same. */
  keeps: boolean;
  /** What is understood of them so far is seen there, and is no part of the message. Not in a plain field, which holds nothing but text. */
  show?: (soFar: string) => void;
  /** The user is done speaking: they go where the caret is now, over what is selected. */
  hold: () => void;
  write: (words: string) => void;
  /** They will not come. */
  drop: () => void;
};

/** What a message becomes with words that come once its field is gone: where the caret was, or at its end if it changed since. */
export function wordsIn(now: string, left: Left, words: string): string {
  const { start, end } = now === left.text ? left : { start: now.length, end: now.length };
  const before = now.slice(0, start);
  const after = now.slice(end);
  return before + spaced(before, words, after) + after;
}

/**
 * Where a place of `before` is in `now`, one edit later: what was written right there comes after it.
 * `caret` is at the end of what was written; null when it says nothing of the edit.
 */
export function movedTo(before: string, now: string, at: number, caret: number | null): number {
  const shorter = Math.min(before.length, now.length);
  let after = 0;
  if (caret !== null && before.endsWith(now.slice(caret))) after = now.length - caret;
  else while (after < shorter && before.at(-1 - after) === now.at(-1 - after)) after++;
  let start = 0;
  while (start < shorter - after && before[start] === now[start]) start++;
  if (at <= start) return at;
  return at < before.length - after ? start : at + now.length - before.length;
}

/** The caret goes elsewhere first: WebKit would take back with one ⌘Z what is typed before and after it at the same place. */
function select(field: HTMLTextAreaElement, start: number, end: number) {
  const elsewhere = start ? 0 : field.value.length;
  field.setSelectionRange(elsewhere, elsewhere);
  field.setSelectionRange(start, end);
}

/** Changes what a field holds without giving it the keyboard. React, which has `value` for its own, hears of it as of an edit. */
function put(field: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
}

/**
 * A place in `field`. `keep` writes the words in its message once the field is gone; without it, they go
 * with it. `example`: whether what it holds is one, which gives way to what the user says.
 */
export function placeIn(field: HTMLTextAreaElement, { keep, example }: { keep?: (left: Left, words: string) => void; example?: () => boolean } = {}): Place {
  const left: Left = { text: "", start: 0, end: 0 };
  const follow = (caret: number | null) => {
    const { text, start, end } = left;
    left.text = field.value;
    left.start = movedTo(text, left.text, start, caret);
    left.end = movedTo(text, left.text, end, caret);
    // What was selected was written over: its place alone is left.
    if (left.text.slice(left.start, left.end) !== text.slice(start, end)) left.end = left.start;
  };
  const edited = () => follow(field.selectionEnd);
  const drop = () => field.removeEventListener("input", edited);
  return {
    keeps: !!keep,
    hold: () => {
      left.text = field.value;
      [left.start, left.end] = example?.() ? [0, left.text.length] : [field.selectionStart, field.selectionEnd];
      field.addEventListener("input", edited);
    },
    write: (words) => {
      drop();
      if (!field.isConnected) return keep?.(left, words);
      // A text set by the page is no edit.
      if (field.value !== left.text) follow(null);
      const { text, start, end } = left;
      const typed = spaced(text.slice(0, start), words, text.slice(end));
      const whole = text.slice(0, start) + typed + text.slice(end);
      // Typed only with the keyboard in it. Lent to it, what the user writes elsewhere would lose it (a
      // name edited in place would end there), and a field behind a dialog does not take it: the
      // dialog's own would get the words.
      if (document.activeElement !== field) {
        const low = end === text.length && field.scrollTop + field.clientHeight >= field.scrollHeight - 1;
        put(field, whole);
        // The end of a full message stays in sight, as with the keyboard in it.
        if (low) field.scrollTop = field.scrollHeight;
        return;
      }
      const after = (at: number) => (at < start ? at : Math.max(at, end) + typed.length - (end - start));
      const caret = [after(field.selectionStart), after(field.selectionEnd)] as const;
      select(field, start, end);
      // Deprecated, but the one way to write in a field that its own ⌘Z knows of.
      if (!document.execCommand("insertText", false, typed)) put(field, whole);
      select(field, ...caret);
      // WebKit does not bring it in sight in a field that is full.
      if (caret[1] === whole.length) field.scrollTop = field.scrollHeight;
    },
    drop,
  };
}
