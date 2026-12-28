// Where the toasts go: the bottom right corner of the window, as long as they cover there neither what
// the user writes in nor what waits for their answer; else higher in the same column.

export type Box = { left: number; top: number; right: number; bottom: number };

/** Between a toast and what it leaves in sight. */
const GAP = 8;
/** A toast of one line: with less than that, nothing could be read. */
const LEAST = 38;

/**
 * The part of `column` where a stack of toasts `height` high covers none of `kept`: the lowest that
 * holds it whole, else the tallest, in which it is cut.
 */
export function toastRoom(column: Box, height: number, kept: Box[]): { top: number; bottom: number } {
  const whole = { top: column.top, bottom: column.bottom };
  let rooms = [whole];
  for (const box of kept) {
    if (box.right + GAP <= column.left || box.left - GAP >= column.right) continue;
    rooms = rooms
      .flatMap(({ top, bottom }) => [
        { top, bottom: Math.min(bottom, box.top - GAP) },
        { top: Math.max(top, box.bottom + GAP), bottom },
      ])
      .filter((room) => room.bottom - room.top >= LEAST);
  }
  const holds = rooms.filter((room) => room.bottom - room.top >= height);
  if (holds.length > 0) return holds.reduce((a, b) => (b.bottom > a.bottom ? b : a));
  return rooms.reduce((a, b) => (b.bottom - b.top > a.bottom - a.top ? b : a), rooms[0] ?? whole);
}
