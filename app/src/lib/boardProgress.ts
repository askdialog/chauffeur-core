// What a workspace's sidebar row shows of its board (docs/adr/workspace-board.md): its done steps
// of all, while it has steps.
import type { ChatProgress } from "@chauffeur/protocol";

export type BoardCount = { text: string; tip: string };

/** Nothing for a workspace whose board has no steps. */
export function boardCount(progress: ChatProgress | undefined): BoardCount | null {
  if (!progress || progress.total <= 0) return null;
  const { done, total } = progress;
  return { text: `${done}/${total}`, tip: `Board: ${done} of ${total} ${total === 1 ? "step" : "steps"} done` };
}
