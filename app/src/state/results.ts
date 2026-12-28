// The results extensions produced lately, which a composer's "+" offers, and the one on its way to a
// chat (docs/adr/extension-pages.md). In memory only: they hold the rows of the user's databases.

import type { ExtensionId } from "@chauffeur/protocol";
import { EXTENSION_PAGES } from "@/lib/extensions";
import { create } from "zustand";
import { type ChatTarget, type ResultCard, resultFile } from "@/lib/resultCard";
import { selectWorkspace, sendToChat, showPage } from "./app";

const KEPT = 5;

export const useResults = create<{ recent: ResultCard[]; adding: ResultCard | null }>(() => ({ recent: [], adding: null }));

/** Keeps a result among the last ones, in the place of the one the same query gave before. */
export function keepResult(card: ResultCard) {
  const same = (one: ResultCard) => one.page === card.page && one.source === card.source && one.query === card.query;
  useResults.setState((s) => ({ recent: [card, ...s.recent.filter((one) => !same(one))].slice(0, KEPT) }));
}

/** A changed source invalidates the results still on offer, including the one in the picker. */
export function forgetResults(matches: (origin: ResultCard["origin"]) => boolean, extension: ExtensionId) {
  const forget = (card: ResultCard) => EXTENSION_PAGES.some((page) => page.extension === extension && page.id === card.page) && matches(card.origin);
  useResults.setState(({ recent, adding }) => ({
    recent: recent.filter((card) => !forget(card)),
    adding: adding && forget(adding) ? null : adding,
  }));
}

/** Asks which chat the result goes to (`AddToChatDialog`); null when it goes to none. */
export function addToChat(card: ResultCard | null) {
  useResults.setState({ adding: card });
}

/** Puts the result being added in a chat's composer, and shows that chat; a workspace that has none gets one. */
export async function resultTo({ workspace, chat }: ChatTarget) {
  const { adding } = useResults.getState();
  if (!adding || !(await sendToChat(workspace.id, chat, "", [await resultFile(adding)]))) return;
  addToChat(null);
  selectWorkspace(workspace.id);
}

/** "Open", on a card in a chat: the page it came from, on that result. */
export function openResult(card: ResultCard) {
  showPage(card.page, null, card);
}
