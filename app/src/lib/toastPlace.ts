// Where the toasts go: the bottom right corner of the window, as long as they cover there neither what
// the user writes in nor what waits for their answer; else higher in the same column. They stay where
// they were put as long as it holds: toasts that follow each line one writes catch the eye.

export type Box = { left: number; top: number; right: number; bottom: number };

/** What a toast leaves in sight. `grows`: a message field, which goes up as one writes in it. */
export type Kept = Box & { grows?: boolean };

type Room = { top: number; bottom: number };

/** Between a toast and what it leaves in sight. */
const GAP = 8;
/** What a message field that reached the toasts may still take without moving them again: four lines. */
const GROWTH = 76;
/** A toast of one line: with less than that, nothing could be read. */
const LEAST = 38;

/**
 * The part of `column` where a stack of toasts `height` high covers none of `kept`: the lowest that
 * holds it whole, else the tallest, in which it is cut. `held` is where its bottom already is: it stays
 * there while that still does, then goes up with lines to come, if it can, rather than one at a time.
 */
export function toastRoom(column: Box, height: number, kept: Kept[], held?: number): Room {
  const rooms = roomsAround(kept, column);
  const holds = (room: Room) => room.bottom - room.top >= height;
  const lowest = (all: Room[]) => all.filter(holds).sort((a, b) => b.bottom - a.bottom)[0];
  const tallest = () => [...rooms].sort((a, b) => b.bottom - b.top - (a.bottom - a.top))[0];
  const best = () => lowest(rooms) ?? tallest() ?? { top: column.top, bottom: column.bottom };
  if (held === undefined) return best();
  const still = rooms.find((room) => held <= room.bottom && holds({ ...room, bottom: held }));
  if (still) return { ...still, bottom: held };
  const grown = kept.map((box) => (box.grows ? { ...box, top: box.top - GROWTH } : box));
  return lowest(roomsAround(grown, column)) ?? best();
}

/** What `kept` leaves free in the column, a line of text at least. */
function roomsAround(kept: Box[], column: Box): Room[] {
  let rooms: Room[] = [{ top: column.top, bottom: column.bottom }];
  for (const box of kept) {
    if (box.right + GAP <= column.left || box.left - GAP >= column.right) continue;
    rooms = rooms
      .flatMap(({ top, bottom }) => [
        { top, bottom: Math.min(bottom, box.top - GAP) },
        { top: Math.max(top, box.bottom + GAP), bottom },
      ])
      .filter((room) => room.bottom - room.top >= LEAST);
  }
  return rooms;
}
