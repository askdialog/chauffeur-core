import type { ChatRow } from "./chat";

/** The end is followed until the reader moves away, regardless of their input device. */
export type ChatScrollIntent = { following: boolean; awaitingUserScroll: boolean };
export type ChatScrollPosition = { top: number; height: number; viewport: number };

export function atChatEnd(position: ChatScrollPosition): boolean {
  return position.height - position.top - position.viewport <= 2;
}

/** Distinguish moving into history from the scroll compensation caused by new row sizes. */
export function afterChatScroll(
  intent: ChatScrollIntent,
  before: ChatScrollPosition,
  after: ChatScrollPosition,
  jumping: boolean,
  measuring = false,
): ChatScrollIntent {
  if (jumping) return { ...intent, following: false };
  // An already queued bottom event must not undo an upward wheel before it takes effect.
  if (intent.awaitingUserScroll && atChatEnd(after)) return intent;
  if (atChatEnd(after)) return { following: true, awaitingUserScroll: false };
  if (measuring && !intent.awaitingUserScroll) return intent;
  if (after.top - before.top < Math.min(0, after.height - before.height) - 1) {
    return { following: false, awaitingUserScroll: false };
  }
  return intent;
}

/** The size used by Virtuoso until a row has been drawn. */
export const CHAT_ROW_ESTIMATE = 60;
export const CHAT_LIST_HEADER = 12;

/** Rows are centred at this width, less their horizontal padding. */
const ROW_MAX_WIDTH = 860;
const ROW_PADDING_X = 40;
/** The chat's body text: 13px, 20px lines, about 6.6px a character. */
const LINE = 20;
const CHAR = 6.6;
const FOLDED: Partial<Record<ChatRow["kind"], number>> = { activity: 33, turn: 36, thinking: 29, tool: 33, notice: 45 };

/**
 * A row's height before it has been drawn, from its text and the list's width. A row above the
 * reader that turns out taller than estimated makes Virtuoso move the scroll position under them
 * as it enters; in WebKit that correction fights a trackpad's scroll and the chat flickers. The
 * closer the estimate, the smaller the correction.
 */
export function estimateChatRowHeight(row: ChatRow, listWidth: number): number {
  const folded = FOLDED[row.kind];
  if (folded !== undefined) return folded;
  if (row.kind !== "assistant" && row.kind !== "user") return CHAT_ROW_ESTIMATE;
  const width = Math.min(listWidth, ROW_MAX_WIDTH) - ROW_PADDING_X;
  // A user's message sits in a narrower bubble.
  const perLine = Math.max(20, Math.floor((row.kind === "user" ? width * 0.8 : width) / CHAR));
  let height = row.kind === "user" ? 41 : 38;
  let fenced = false;
  let blank = false;
  for (const line of row.text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      height += 12;
      continue;
    }
    // A code block scrolls sideways rather than wrap.
    if (fenced) height += 19;
    else if (line.trim() === "") blank = true;
    else {
      if (blank) height += 7;
      blank = false;
      if (/^\s*\|/.test(line)) height += 30;
      else if (/^#{1,6}\s/.test(line)) height += 30;
      else height += Math.ceil(line.length / perLine) * LINE;
    }
  }
  return Math.round(height);
}

export function chatRowPosition(
  ranges: readonly { startIndex: number; endIndex: number; size: number }[],
  index: number,
): { top: number; height: number } {
  let top = 0;
  let next = 0;
  for (const range of ranges) {
    if (index < range.startIndex) return { top: top + (index - next) * CHAT_ROW_ESTIMATE, height: CHAT_ROW_ESTIMATE };
    top += (range.startIndex - next) * CHAT_ROW_ESTIMATE;
    if (index <= range.endIndex) return { top: top + (index - range.startIndex) * range.size, height: range.size };
    top += (range.endIndex - range.startIndex + 1) * range.size;
    next = range.endIndex + 1;
  }
  return { top: top + (index - next) * CHAT_ROW_ESTIMATE, height: CHAT_ROW_ESTIMATE };
}
