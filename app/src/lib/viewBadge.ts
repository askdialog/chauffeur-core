// What a view's tab (Chat, Board, Terminal, Processes) shows after its label: that something is
// open in it, and how many once there are several, or the board's steps done out of all of them.
// The text stays faint; an activity mark (a command running or finished in a terminal, an agent
// working or waiting for the user) keeps its colour and takes the place of the faint dot, beside it.

import type { Board } from "@chauffeur/protocol";

export type ViewActivity = "running" | "unseen" | "working" | "attention";

export type ViewBadge = {
  /** A count, shown when more than one thing is open, or a board's progress ("3/7"). */
  text: string | null;
  dot: "faint" | ViewActivity | null;
};

export function viewBadge(open: number, activity: ViewActivity | null = null): ViewBadge {
  return { text: open > 1 ? String(open) : null, dot: activity ?? (open === 1 ? "faint" : null) };
}

/** The Board tab's: its steps done out of all of them, nothing while it has none. */
export function boardBadge(board: Board | null): ViewBadge {
  if (!board?.steps.length) return { text: null, dot: null };
  const done = board.steps.filter((step) => step.status === "done").length;
  return { text: `${done}/${board.steps.length}`, dot: null };
}
