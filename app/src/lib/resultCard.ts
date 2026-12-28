// A result an extension hands to a chat: a table of values, with the query it comes from. It goes
// with the message as a file of its own type, which the chat's agent reads as JSON and the chat
// shows as a card (docs/adr/extension-pages.md).

import type { ChatInfo, JsonValue, WorkspaceInfo } from "@chauffeur/protocol";
import { EXTENSION_PAGES, type ExtensionPage } from "./extensions";
import { type PendingImage, readAttachment } from "./images";

/** Not one of the types the daemon gives a known extension, so it stays the attachment's. */
export const RESULT_TYPE = "application/vnd.chauffeur.result+json";

/** Half of what `files.read` sends back of a text file: past it the card could not show. */
const MAX_BYTES = 1 << 20;

export type ResultCard = {
  title: string;
  /** Where the rows come from ("shop"), and which kind of place that is ("Production"), whose tone the card takes. */
  source: string;
  environment: string;
  tone: "danger" | "attention" | "success" | "neutral";
  query: string;
  columns: string[];
  rows: (string | null)[][];
  /** The result had more rows than these. */
  truncated: boolean;
  /** When the rows were read, RFC 3339. */
  read_at: string;
  /** The page that opens it again, and what that page needs to. */
  page: ExtensionPage;
  origin: JsonValue;
};

/** The file that goes with the message; a result too large keeps its first rows. */
export async function resultFile(result: ResultCard): Promise<PendingImage & { result: ResultCard }> {
  let card = result;
  let file = asFile(card);
  while (file.size > MAX_BYTES && card.rows.length > 0) {
    card = { ...card, rows: card.rows.slice(0, Math.floor(card.rows.length * 0.8)), truncated: true };
    file = asFile(card);
  }
  return { ...(await readAttachment(file)), result: card };
}

const asFile = (card: ResultCard) => new File([JSON.stringify(card)], `${card.title}.result`, { type: RESULT_TYPE });

const isText = (value: unknown): value is string => typeof value === "string";

/** The card a file of this type holds; null when it holds none. */
export function parseResult(text: string): ResultCard | null {
  let card: Partial<ResultCard> | null;
  try {
    card = JSON.parse(text);
  } catch {
    return null;
  }
  const whole =
    [card?.title, card?.source, card?.environment, card?.query].every(isText) &&
    EXTENSION_PAGES.some(({ id }) => id === card?.page) &&
    Array.isArray(card?.columns) && card.columns.every(isText) &&
    Array.isArray(card.rows) && card.rows.every((row) => Array.isArray(row) && row.every((cell) => cell === null || isText(cell)));
  return whole ? (card as ResultCard) : null;
}

export const rowCount = ({ rows }: ResultCard): string => `${rows.length} ${rows.length === 1 ? "row" : "rows"}`;

/** Under a card that shows its first `shown` rows: those it leaves out, and what the agent reads. */
export function rowsLeft(card: ResultCard, shown: number): string {
  const rows = card.rows.length;
  if (rows === 0) return "No rows.";
  const left = rows - shown;
  const reads = left > 0 ? `all ${rows}` : rows === 1 ? "this row" : `these ${rows} rows`;
  return `${left > 0 ? `${left} more ${left === 1 ? "row" : "rows"}. ` : ""}The agent reads ${reads}${card.truncated ? ", the first of a longer result" : ""}.`;
}

/** A conversation a result can go to; a workspace that has none gets a new one. */
export type ChatTarget = { workspace: WorkspaceInfo; chat: ChatInfo | null; at: string };

/** The conversation behind the page first (`behind`, a chat's id), then the others, the last active first. */
export function chatTargets(workspaces: WorkspaceInfo[], chats: ChatInfo[], behind: string | null): ChatTarget[] {
  return workspaces
    .filter((workspace) => workspace.state === "ready")
    .flatMap((workspace): ChatTarget[] => {
      const open = chats.filter((chat) => chat.workspace_id === workspace.id && !chat.closed && !chat.parent_chat);
      if (open.length === 0) return [{ workspace, chat: null, at: workspace.created_at }];
      return open.map((chat) => ({ workspace, chat, at: chat.last_activity_at ?? chat.created_at }));
    })
    .sort((a, b) => Number(b.chat?.id === behind) - Number(a.chat?.id === behind) || b.at.localeCompare(a.at));
}
