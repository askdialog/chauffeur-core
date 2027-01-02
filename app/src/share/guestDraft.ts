import type { FromGuest, ToGuest, WorkspaceShareSnapshot } from "@chauffeur/protocol";

type Draft = Extract<FromGuest, { type: "suggest" | "comment" }>;
type Discussion = Pick<WorkspaceShareSnapshot, "comments" | "suggestions">;

/** Existing servers echo the list, including the new entry. Ignore old copies of the same text. */
export function receipt(draft: Draft, before: Discussion, email: string) {
  const suggestions = draft.type === "suggest";
  const known = new Set((suggestions ? before.suggestions : before.comments).map((item) => item.id));
  return (update: ToGuest): boolean | undefined => {
    if (update.type === "error" || update.type === "refused") return false;
    const source = update.type === "snapshot" ? update.snapshot : update;
    const items = suggestions && "suggestions" in source ? source.suggestions : !suggestions && "comments" in source ? source.comments : [];
    for (const item of items) {
      if (known.has(item.id) || item.chat !== draft.chat || item.author.email !== email || item.text !== draft.text.trim()) continue;
      if (draft.type === "suggest") return true;
      if ("message" in item && item.reply_to === draft.reply_to && (draft.reply_to || (item.message === draft.message && item.quote === draft.quote.trim()))) return true;
    }
  };
}
