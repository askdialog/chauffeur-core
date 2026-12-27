// The folded sidebar (docs/adr/sidebar-rail.md): which workspaces keep a tile on its rail, the two
// letters of each, and what its mark says. Pure. What the sidebar lists, and in what order, is worked
// out in `workspaceOrder.ts`: the rail only narrows it.

import type { WorkspaceInfo } from "@chauffeur/protocol";
import { workspaceName } from "./format";
import { shownActivity } from "./workspaceActivity";
import type { SidebarGroup, SidebarRow } from "./workspaceOrder";

/** The mark at a tile's corner, with the meaning of its row's dot; `unseen` is the row's unread dot. */
export type TileMark = "waits" | "works" | "failed" | "unseen";

/** What a workspace is at, for its mark and in words; null when there is nothing to say. */
export function tileState(workspace: WorkspaceInfo): { mark: TileMark; text: string } | null {
  if (workspace.state === "creating") return { mark: "works", text: "Being created" };
  if (workspace.state === "cleanup_failed") return { mark: "failed", text: "Could not be archived" };
  switch (shownActivity(workspace)) {
    case "needs_input":
      return { mark: "waits", text: "Waits for you" };
    case "working":
      return { mark: "works", text: "Working" };
    case "error":
      return { mark: "failed", text: "Stopped on an error" };
    case "idle":
      return workspace.unread ? { mark: "unseen", text: "Not seen" } : null;
  }
}

function keepsTile(workspace: WorkspaceInfo): boolean {
  const mark = tileState(workspace)?.mark;
  // An archive that failed is the user's to try again, though it leaves nothing to read.
  return workspace.pinned || !!workspace.unread || mark === "waits" || mark === "works" || workspace.state === "cleanup_failed";
}

/** A place on the rail, by its workspace; without a row, it is left empty. */
export type TilePlace = { id: string; row: SidebarRow | undefined };

/**
 * The workspaces that keep a tile, in the sidebar's order, folded there or not, and how many others
 * it lists. `shown` is the one the main area shows. While nothing may move, `still` are the tiles as
 * they were drawn: none comes, goes or changes place, and one that left the sidebar leaves its empty.
 */
export function railTiles(groups: SidebarGroup[], shown: string | null, still: string[] | null): { tiles: TilePlace[]; others: number } {
  const rows = new Map(groups.flatMap((group) => group.rows.map((row) => [row.workspace.id, row] as const)));
  const ids = still ?? [...rows].filter(([id, { workspace }]) => id === shown || keepsTile(workspace)).map(([id]) => id);
  const tiles = ids.map((id) => ({ id, row: rows.get(id) }));
  return { tiles, others: rows.size - tiles.filter(({ row }) => row).length };
}

/** The two letters that stand for a workspace: its folder's when its name has none. */
export function initials(workspace: Pick<WorkspaceInfo, "title" | "slug">): string {
  return lettersOf(workspaceName(workspace)) || lettersOf(workspace.slug);
}

/** Emoji that Unicode also counts among the letters and digits: ℹ️, 1️⃣. */
const EMOJI = /\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3/gu;

/** Articles and prepositions, in French and in English: they tell nothing of a name. */
const SMALL_WORDS = new Set(
  "le la les un une des du de à au aux en et ou pour par sur sous dans avec sans vers chez via the a an of to for and or in into on at by with from".split(" "),
);

/** Of the first two words, small ones passed over, or the first two of a single one; of small ones when there is no other. */
function lettersOf(name: string): string {
  // "l'" and "d'" are passed over too. Another apostrophe does not cut a word.
  const text = name.replace(EMOJI, " ").replace(/\b[ld]['’]/gi, " ").replace(/['’]/g, "");
  const words = [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)];
  // The A of "A/B" is no article.
  const telling = words.filter(({ 0: word, index }) => !SMALL_WORDS.has(word.normalize("NFC").toLowerCase()) || text[index + 1] === "/");
  // A letter goes with its accents, typed apart or not.
  const [first, second] = (telling.length > 0 ? telling : words).map(([word]) => word.match(/.\p{M}*/gu) ?? []);
  return [first?.[0], second?.[0] ?? first?.[1]].join("").toUpperCase();
}
