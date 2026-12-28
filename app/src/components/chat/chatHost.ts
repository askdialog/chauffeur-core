// What a chat's rows ask of the place that shows them: in the app, the daemon (attachments, the
// workspace's chats, its settings); on a workspace share's page, nothing of it. The rows read it
// from a context, so that the share page's build carries no daemon connection.

import type { Attachment, ChatInfo, RunCommand } from "@chauffeur/protocol";
import { createContext } from "react";
import type { ResultCard } from "@/lib/resultCard";

export type ChatHost = {
  /** Where an attachment of a workspace is served; null where none is (a share page). */
  attachmentUrl: (workspaceId: string, attachment: Attachment) => string | null;
  /** The result an extension handed over, read from its attachment; null when that holds none. */
  readResult: (workspaceId: string, attachment: Attachment) => Promise<ResultCard | null>;
  /** Shows a result where it comes from; null where nothing can (a share page). */
  openResult: ((card: ResultCard) => void) | null;
  /** Every chat known, to find a delegate call's delegated chat. */
  chats: Record<string, ChatInfo>;
  /** Shows a chat (a delegated one), reopened if closed. */
  openChat: (chat: ChatInfo) => void;
  isExplore: (workspaceId: string) => boolean;
  /** The machine a workspace moved to; null while it runs here. */
  movedTo: (workspaceId: string) => string | null;
  /** What runs a workspace's repos already, as far as is known. */
  runCommands: (workspaceId: string) => RunCommand[];
  /** Who answers an open request when the reader cannot (a share page: the owner's name). */
  waitingFor: string | null;
};

export const NO_HOST: ChatHost = {
  attachmentUrl: () => null,
  readResult: async () => null,
  openResult: null,
  chats: {},
  openChat: () => {},
  isExplore: () => false,
  movedTo: () => null,
  runCommands: () => [],
  waitingFor: null,
};

export const ChatHostContext = createContext<ChatHost>(NO_HOST);
